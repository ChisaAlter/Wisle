// Declarative full-layer boundary rule with per-edge ratchet baseline.
// Enforces an explicit allowed-target matrix across src/ and mobile/web/ for
// both CommonJS require()/require.resolve() and ESM import/export/import().
import fs from 'node:fs';
import path from 'node:path';
import baselineData from '../layer-boundary-baseline.json' with { type: 'json' };

const defaultBaseline = /** @type {{ allowedEdges: Record<string, string[]> }} */ (baselineData);

const EXTENSIONS = ['', '.js', '.cjs', '.mjs', '/index.js', '/index.cjs', '/index.mjs'];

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
 * @param {string} relPath
 * @param {string[]} layerNames
 * @returns {string | null}
 */
function matchLayer(relPath, layerNames) {
  const lower = relPath.toLowerCase();
  for (const layer of layerNames) {
    const prefix = `${layer.toLowerCase()}/`;
    if (lower === layer.toLowerCase() || lower.startsWith(prefix)) {
      return layer;
    }
  }
  return null;
}

/**
 * Extract repo-relative path anchored at one of the declared layers.
 * @param {string} filename
 * @param {string[]} layerNames
 * @returns {{ relPath: string, layer: string } | null}
 */
function extractSourceInfo(filename, layerNames) {
  const normalized = filename.replace(/\\/g, '/');
  if (normalized === '<input>') return null;
  const lower = normalized.toLowerCase();
  for (const layer of layerNames) {
    const needle = `${layer.toLowerCase()}/`;
    const idx = lower.indexOf(needle);
    if (idx === 0 || (idx > 0 && lower[idx - 1] === '/')) {
      return {
        relPath: normalized.slice(idx),
        layer,
      };
    }
  }
  return null;
}

/**
 * Resolve a specifier to a repo-relative target path (if it points into a known layer).
 * @param {string} sourceRelPath
 * @param {string} rawSpecifier
 * @param {string[]} layerNames
 * @param {string} cwd
 * @returns {{ targetPath: string, layer: string } | null}
 */
function resolveTargetInfo(sourceRelPath, rawSpecifier, layerNames, cwd) {
  const spec = rawSpecifier.trim().replace(/\\/g, '/');
  if (!spec) return null;
  const lowerSpec = spec.toLowerCase();

  /** @type {string | null} */
  let candidate = null;
  if (lowerSpec.startsWith('file://')) {
    try {
      const pathname = decodeURIComponent(new URL(spec).pathname);
      const info = extractSourceInfo(pathname, layerNames);
      if (!info) return null;
      candidate = info.relPath;
    } catch {
      return null;
    }
  } else if (lowerSpec === '.' || lowerSpec === '..' || lowerSpec.startsWith('./') || lowerSpec.startsWith('../')) {
    const fileDir = path.posix.dirname(sourceRelPath);
    candidate = path.posix.normalize(path.posix.join(fileDir, spec));
  } else {
    const stripped = spec.replace(/^\/+/, '');
    if (matchLayer(stripped, layerNames)) {
      candidate = stripped;
    }
  }

  if (!candidate) return null;
  const layer = matchLayer(candidate, layerNames);
  if (!layer) return null;

  // Prefer canonical on-disk path (with extension) when available.
  const lowerCand = candidate.toLowerCase();
  for (const ext of EXTENSIONS) {
    const withExt = candidate + ext;
    const abs = path.join(cwd, withExt);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return { targetPath: withExt, layer };
      }
    } catch {
      // ignore fs errors on virtual filenames
    }
  }
  return { targetPath: lowerCand, layer };
}

/**
 * @param {string} targetPath
 * @param {Set<string>} allowSet
 * @returns {string | null}
 */
function findAllowlistMatch(targetPath, allowSet) {
  const lower = targetPath.toLowerCase();
  for (const ext of EXTENSIONS) {
    const key = lower + ext;
    if (allowSet.has(key)) return key;
  }
  return null;
}

/**
 * @param {any} callee
 * @returns {boolean}
 */
function isRequireOrResolve(callee) {
  if (!callee) return false;
  if (callee.type === 'Identifier' && callee.name === 'require') return true;
  if (callee.type !== 'MemberExpression') return false;
  if (callee.object.type !== 'Identifier' || callee.object.name !== 'require') return false;
  if (callee.computed) {
    return callee.property.type === 'Literal' && callee.property.value === 'resolve';
  }
  return callee.property.type === 'Identifier' && callee.property.name === 'resolve';
}

/** @type {import('eslint').Rule.RuleModule} */
export const layerBoundary = {
  meta: {
    type: 'problem',
    docs: {
      description: 'enforce declarative cross-layer import boundaries with a checked-in ratchet baseline',
    },
    schema: [
      {
        type: 'object',
        properties: {
          layers: {
            type: 'object',
            additionalProperties: {
              type: 'array',
              items: { type: 'string' },
            },
          },
          allowedEdges: {
            type: 'object',
            additionalProperties: {
              type: 'array',
              items: { type: 'string' },
            },
          },
        },
        required: ['layers'],
        additionalProperties: false,
      },
    ],
    messages: {
      forbiddenLayer:
        '{{fromLayer}}/** 禁止跨层依赖 {{toLayer}}/**（收到 "{{specifier}}"）；允许的目标层：{{allowed}}。请将共享逻辑下沉到 src/shared/，或通过依赖注入传入协作者。',
      staleAllowlist:
        'scripts/layer-boundary-baseline.json 中存在已失效的跨层豁免 "{{from}} -> {{to}}"（代码中已不再引用）；请将其从基线中删除以收紧边界。',
    },
  },
  create(context) {
    const option = context.options[0];
    if (!option?.layers) return {};
    /** @type {Record<string, string[]>} */
    const layersMap = option.layers;
    // Match longer layer names first (e.g. src/main-launcher before src/main).
    const layerNames = Object.keys(layersMap).sort((a, b) => b.length - a.length);

    const sourceInfo = extractSourceInfo(context.filename, layerNames);
    if (!sourceInfo) return {};
    const { relPath: sourceRelPath, layer: sourceLayer } = sourceInfo;

    const allowedTargets = new Set((layersMap[sourceLayer] || []).map((l) => l.toLowerCase()));
    const allowedDisplay = (layersMap[sourceLayer] || []).join(', ') || '(none)';

    /** @type {Record<string, string[]>} */
    const rawAllowedEdges = option.allowedEdges !== undefined
      ? option.allowedEdges
      : defaultBaseline.allowedEdges;

    const sourceKeyLower = sourceRelPath.toLowerCase();
    /** @type {Map<string, string>} */
    const allowCanonicalByLower = new Map();
    for (const [from, targets] of Object.entries(rawAllowedEdges || {})) {
      if (from.toLowerCase() !== sourceKeyLower) continue;
      for (const target of targets || []) {
        allowCanonicalByLower.set(target.toLowerCase(), target);
      }
    }
    const allowSet = new Set(allowCanonicalByLower.keys());
    /** @type {Set<string>} */
    const seenAllowed = new Set();
    const cwd = context.cwd || process.cwd();

    /**
     * @param {any} reportNode
     * @param {any} sourceNode
     */
    function checkSource(reportNode, sourceNode) {
      const specifier = staticStringValue(sourceNode);
      if (specifier === null) return;
      const target = resolveTargetInfo(sourceRelPath, specifier, layerNames, cwd);
      if (!target) return;
      if (allowedTargets.has(target.layer.toLowerCase())) return;

      const matched = findAllowlistMatch(target.targetPath, allowSet);
      if (matched) {
        seenAllowed.add(matched);
        return;
      }

      context.report({
        node: reportNode,
        messageId: 'forbiddenLayer',
        data: {
          fromLayer: sourceLayer,
          toLayer: target.layer,
          specifier,
          allowed: allowedDisplay,
        },
      });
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
      CallExpression(node) {
        if (isRequireOrResolve(node.callee) && node.arguments.length > 0) {
          checkSource(node.arguments[0], node.arguments[0]);
        }
      },
      'Program:exit'(node) {
        for (const [lowerTarget, canonicalTarget] of allowCanonicalByLower.entries()) {
          if (!seenAllowed.has(lowerTarget)) {
            context.report({
              node,
              messageId: 'staleAllowlist',
              data: {
                from: sourceRelPath,
                to: canonicalTarget,
              },
            });
          }
        }
      },
    };
  },
};
