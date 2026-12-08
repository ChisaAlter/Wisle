// Shared layer boundary: src/shared/** must stay independent of src/main/**,
// src/preload/**, and src/renderer/** across both CommonJS require() and ESM
// import/export forms (ESLint's no-restricted-modules is deprecated for v11
// and lacks path-aware resolution across nested src/shared/** directories).
import path from 'node:path';

const FORBIDDEN_LAYER_RE = /^src\/(main|preload|renderer)(?:\/|$)/;
const FILE_URL_LAYER_RE = /\/src\/(main|preload|renderer)(?:\/|$)/;
const SHARED_ANCHOR_RE = /(?:^|\/)(src\/shared\/.*)$/i;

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
 * @returns {string | null}
 */
function sharedFileDir(filename) {
  const normalized = filename.replace(/\\/g, '/');
  if (normalized === '<input>') return 'src/shared';
  const match = SHARED_ANCHOR_RE.exec(normalized);
  return match ? path.posix.dirname(match[1].toLowerCase()) : null;
}

/**
 * @param {string} fileDir
 * @param {string} rawSpecifier
 * @returns {string | null}
 */
function forbiddenTargetLayer(fileDir, rawSpecifier) {
  const spec = rawSpecifier.trim().replace(/\\/g, '/');
  if (!spec) return null;
  const lowerSpec = spec.toLowerCase();
  if (lowerSpec.startsWith('file://')) {
    try {
      const pathname = decodeURIComponent(new URL(spec).pathname).toLowerCase();
      const match = FILE_URL_LAYER_RE.exec(pathname);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  }
  if (lowerSpec === '.' || lowerSpec === '..' || lowerSpec.startsWith('./') || lowerSpec.startsWith('../')) {
    const resolved = path.posix.normalize(path.posix.join(fileDir.toLowerCase(), lowerSpec));
    const match = FORBIDDEN_LAYER_RE.exec(resolved);
    return match ? match[1] : null;
  }
  const direct = FORBIDDEN_LAYER_RE.exec(lowerSpec.replace(/^\/+/, ''));
  return direct ? direct[1] : null;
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
export const sharedLayerBoundary = {
  meta: {
    type: 'problem',
    docs: {
      description: 'disallow src/shared/** modules from importing or requiring src/main/**, src/preload/**, or src/renderer/**',
    },
    schema: [],
    messages: {
      forbiddenLayer:
        'src/shared/** 属于底层共享模块，禁止反向依赖 src/{{layer}}/**（收到 "{{specifier}}"）；请将纯数据/纯函数下沉到 src/shared/ 后再由各层引用。',
    },
  },
  create(context) {
    const fileDir = sharedFileDir(context.filename);
    if (!fileDir) return {};
    const baseDir = fileDir;

    /**
     * @param {any} reportNode
     * @param {any} sourceNode
     */
    function checkSource(reportNode, sourceNode) {
      const specifier = staticStringValue(sourceNode);
      if (specifier === null) return;
      const layer = forbiddenTargetLayer(baseDir, specifier);
      if (layer) {
        context.report({
          node: reportNode,
          messageId: 'forbiddenLayer',
          data: { layer, specifier },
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
      CallExpression(node) {
        if (isRequireOrResolve(node.callee) && node.arguments.length > 0) {
          checkSource(node.arguments[0], node.arguments[0]);
        }
      },
    };
  },
};
