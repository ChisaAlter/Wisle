// Static circular-dependency guardrail for CommonJS require() and ESM
// import/export graphs within a configured directory root (e.g. src/main).
import fs from 'node:fs';
import path from 'node:path';

const SPECIFIER_RE = /(?:require(?:\.resolve)?\s*\(\s*|import\s*\(\s*|\b(?:import|export)\b[^'"\n;]*?\bfrom\s*)(['"`])([^'"`\r\n]+)\1/g;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:js|cjs|mjs)$/i;
const RESOLVE_EXTENSIONS = ['.js', '.cjs', '.mjs'];

/** @type {Map<string, { mtimeMs: number, deps: string[] }>} */
const diskDepsCache = new Map();

/**
 * @param {string} filePath
 * @returns {string}
 */
function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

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
 * @param {any} callee
 * @returns {boolean}
 */
function isRequireCall(callee) {
  return Boolean(callee && callee.type === 'Identifier' && callee.name === 'require');
}

/**
 * Strip JS line and block comments while preserving string literals so
 * commented-out require()/import statements do not create false edges.
 * @param {string} source
 * @returns {string}
 */
function stripComments(source) {
  return source.replace(
    /'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|`(?:\\.|[^`\\])*`|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith('//') || match.startsWith('/*') ? ' ' : match),
  );
}

/**
 * Resolve a relative specifier from `fromFile` to an existing file on disk.
 * @param {string} fromFile
 * @param {string} specifier
 * @returns {string | null}
 */
function resolveRelativeModule(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base];
  for (const ext of RESOLVE_EXTENSIONS) {
    candidates.push(`${base}${ext}`);
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    candidates.push(path.join(base, `index${ext}`));
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return path.normalize(candidate);
      }
    } catch {
      // Candidate does not exist; try next extension.
    }
  }
  return null;
}

/**
 * @param {string} filePath
 * @param {string} rootAbs
 * @returns {boolean}
 */
function isInRoot(filePath, rootAbs) {
  const rel = path.relative(rootAbs, filePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Read and cache static relative dependencies for a module on disk.
 * @param {string} filePath
 * @param {string} rootAbs
 * @returns {string[]}
 */
function readDiskDeps(filePath, rootAbs) {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(filePath).mtimeMs;
  } catch {
    return [];
  }
  const cached = diskDepsCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.deps;
  }
  let source = '';
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const cleaned = stripComments(source);
  /** @type {Set<string>} */
  const deps = new Set();
  SPECIFIER_RE.lastIndex = 0;
  let match = SPECIFIER_RE.exec(cleaned);
  while (match !== null) {
    const resolved = resolveRelativeModule(filePath, match[2]);
    if (resolved && isInRoot(resolved, rootAbs) && !TEST_FILE_RE.test(resolved)) {
      deps.add(resolved);
    }
    match = SPECIFIER_RE.exec(cleaned);
  }
  const list = [...deps];
  diskDepsCache.set(filePath, { mtimeMs, deps: list });
  return list;
}

/**
 * Find the shortest dependency path from `startFile` back to `targetFile`.
 * @param {string} startFile
 * @param {string} targetFile
 * @param {string} rootAbs
 * @returns {string[] | null}
 */
function findPathToTarget(startFile, targetFile, rootAbs) {
  if (startFile === targetFile) return [startFile];
  /** @type {Array<{ file: string, chain: string[] }>} */
  const queue = [{ file: startFile, chain: [startFile] }];
  /** @type {Set<string>} */
  const visited = new Set([startFile]);
  for (let head = 0; head < queue.length; head += 1) {
    const { file, chain } = queue[head];
    const nextFiles = readDiskDeps(file, rootAbs);
    for (const next of nextFiles) {
      if (next === targetFile) {
        return [...chain, next];
      }
      if (!visited.has(next)) {
        visited.add(next);
        queue.push({ file: next, chain: [...chain, next] });
      }
    }
  }
  return null;
}

/**
 * @param {string[]} cycleNodes
 * @param {string} cwd
 * @param {Set<string>[]} allowSets
 * @returns {boolean}
 */
function isCycleAllowed(cycleNodes, cwd, allowSets) {
  if (allowSets.length === 0) return false;
  const relNodes = cycleNodes.map((node) => toPosix(path.relative(cwd, node)).toLowerCase());
  return allowSets.some((allowed) => relNodes.every((node) => allowed.has(node)));
}

/** @type {import('eslint').Rule.RuleModule} */
export const noCircularDeps = {
  meta: {
    type: 'problem',
    docs: {
      description: 'disallow circular static require/import dependencies within a configured module root',
    },
    schema: [
      {
        type: 'object',
        properties: {
          rootDir: { type: 'string' },
          allowCycles: {
            type: 'array',
            items: {
              type: 'array',
              items: { type: 'string' },
            },
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      circularDependency:
        '检测到循环依赖：{{cycle}}；请将共享状态或事件总线抽离到无反向依赖的叶模块（如 src/main/window-registry.js）或通过启动入口注入。',
    },
  },
  create(context) {
    const filename = context.filename;
    if (!filename || filename === '<input>') return {};
    const currentFile = path.normalize(path.resolve(filename));
    const options = context.options[0] || {};
    const cwd = context.cwd || process.cwd();
    const rootAbs = path.normalize(path.resolve(cwd, options.rootDir || 'src/main'));
    if (!isInRoot(currentFile, rootAbs)) return {};

    /** @type {Set<string>[]} */
    const allowSets = Array.isArray(options.allowCycles)
      ? options.allowCycles.map((/** @type {string[]} */ group) => new Set(
          group.map((entry) => toPosix(entry).toLowerCase()),
        ))
      : [];

    /**
     * @param {any} reportNode
     * @param {any} sourceNode
     */
    function checkSource(reportNode, sourceNode) {
      const specifier = staticStringValue(sourceNode);
      if (!specifier || !specifier.startsWith('.')) return;
      const targetFile = resolveRelativeModule(currentFile, specifier);
      if (!targetFile || !isInRoot(targetFile, rootAbs) || TEST_FILE_RE.test(targetFile)) return;
      const pathBack = findPathToTarget(targetFile, currentFile, rootAbs);
      if (!pathBack) return;
      const cycleFiles = [currentFile, ...pathBack];
      const uniqueNodes = cycleFiles.slice(0, -1);
      if (isCycleAllowed(uniqueNodes, cwd, allowSets)) return;
      const cycle = cycleFiles
        .map((file) => toPosix(path.relative(cwd, file)))
        .join(' -> ');
      context.report({
        node: reportNode,
        messageId: 'circularDependency',
        data: { cycle },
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
        if (isRequireCall(node.callee) && node.arguments.length > 0) {
          checkSource(node.arguments[0], node.arguments[0]);
        }
      },
    };
  },
};
