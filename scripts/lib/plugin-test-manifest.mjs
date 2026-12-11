// Zero-dependency manifest of all bundled first-party plugin test suites.
// Shared by `scripts/run-plugin-tests.mjs` and `scripts/check-regression-guards.mjs`
// so adding a new bundled plugin with test files without wiring it here fails CI.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fail, walk, rel, read } from './gate.mjs';

/** @typedef {{ dir: string, globs: readonly string[] }} PureNodePluginSuite */
/** @typedef {{ dir: string, globs: readonly string[], runner: string, cleanupDirs: readonly string[], useEsbuildHook?: boolean }} BuildBackedPluginSuite */

/** @type {readonly PureNodePluginSuite[]} */
export const PURE_NODE_PLUGIN_SUITES = [
  {
    dir: 'vendor/dsh-project',
    globs: ['vendor/dsh-project/tests/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-deepseek-tools',
    globs: [
      'vendor/dsh-deepseek-tools/tests/*.test.mjs',
      'vendor/dsh-deepseek-tools/lib/desktop-confirm.test.js',
    ],
  },
  {
    dir: 'vendor/dsh-remote',
    globs: ['vendor/dsh-remote/lib/*.test.js'],
  },
  {
    dir: 'vendor/dsh-cloud',
    globs: ['vendor/dsh-cloud/tests/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-whale',
    globs: [
      'vendor/dsh-whale/tests/*.test.mjs',
      'vendor/dsh-whale/src/client/**/*.test.mjs',
    ],
  },
  {
    dir: 'vendor/dsh-im',
    globs: [
      'vendor/dsh-im/*.test.mjs',
      'vendor/dsh-im/tests/*.test.mjs',
    ],
  },
  {
    dir: 'vendor/dsh-task-control',
    globs: ['vendor/dsh-task-control/tests/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-platform-session',
    globs: ['vendor/dsh-platform-session/tests/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-shared',
    globs: ['vendor/dsh-shared/lib/*.test.mjs'],
  },
  {
    dir: 'vendor/dsh-engineering-policy',
    globs: ['vendor/dsh-engineering-policy/tests/*.test.mjs'],
  },
  {
    dir: 'dsh-acp',
    globs: ['dsh-acp/tests/*.test.mjs'],
  },
];

/** @type {readonly BuildBackedPluginSuite[]} */
export const BUILD_BACKED_PLUGIN_SUITES = [
  {
    dir: 'vendor/dsh-usage-panel',
    globs: ['vendor/dsh-usage-panel/tests/**/*.test.ts'],
    runner: 'vendor/dsh-usage-panel/scripts/run-tests.mjs',
    cleanupDirs: ['vendor/dsh-usage-panel/tests-dist'],
    useEsbuildHook: true,
  },
];

/** @returns {string[]} */
export function getAllPureNodePluginGlobs() {
  return PURE_NODE_PLUGIN_SUITES.flatMap((suite) => [...suite.globs]);
}

/** @returns {Map<string, readonly string[]>} */
function getPluginTestManifestMap() {
  /** @type {Map<string, readonly string[]>} */
  const map = new Map();
  for (const suite of PURE_NODE_PLUGIN_SUITES) {
    map.set(suite.dir, suite.globs);
  }
  for (const suite of BUILD_BACKED_PLUGIN_SUITES) {
    map.set(suite.dir, suite.globs);
  }
  return map;
}

const PLUGIN_TEST_FILE_RE = /(?:^|\/)[^/]+\.test\.[^/]+$/;
const PLUGIN_TEST_IGNORED_SEGMENTS = new Set(['node_modules', 'tests-dist', '.tmp', 'dist', '.git', 'artifacts']);

/**
 * Convert a simple POSIX glob (`*`, `**`, `?`) into an anchored RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
function globToRegExp(pattern) {
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

/**
 * Extract shipped bundled plugin directories from package.json#build.extraResources.
 * @param {any} pkg
 * @returns {string[]}
 */
function shippedPluginDirs(pkg) {
  const resources = pkg?.build?.extraResources;
  if (!Array.isArray(resources)) return [];
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const entry of resources) {
    if (!entry || typeof entry !== 'object') continue;
    const from = typeof entry.from === 'string' ? entry.from.replace(/\\/g, '/').replace(/\/+$/, '') : '';
    const filter = Array.isArray(entry.filter) ? entry.filter : [];
    if (from === 'vendor') {
      for (const pat of filter) {
        if (typeof pat !== 'string' || pat.startsWith('!')) continue;
        const m = /^([^/]+)\/\*\*$/.exec(pat);
        if (m) dirs.add(`vendor/${m[1]}`);
      }
    } else if (from && !from.includes('/')) {
      const shipsCode = filter.some((/** @type {unknown} */ pat) => typeof pat === 'string' && !pat.startsWith('!') && (pat === '**/*' || pat === 'lib/**' || pat === 'package.json'));
      if (shipsCode) dirs.add(from);
    }
  }
  return [...dirs].sort();
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
export function checkBundledPluginTestsMapped(root, violations) {
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return;
  let pkg;
  try {
    pkg = JSON.parse(read(pkgPath));
  } catch {
    return;
  }
  const manifest = getPluginTestManifestMap();
  for (const pluginDir of shippedPluginDirs(pkg)) {
    const absDir = join(root, pluginDir);
    if (!existsSync(absDir)) continue;
    /** @type {string[]} */
    const testFiles = [];
    for (const full of walk(absDir)) {
      const r = rel(root, full);
      const subParts = r.slice(pluginDir.length + 1).split('/');
      if (subParts.some((seg) => PLUGIN_TEST_IGNORED_SEGMENTS.has(seg))) continue;
      if (PLUGIN_TEST_FILE_RE.test(r)) testFiles.push(r);
    }
    if (testFiles.length === 0) continue;
    const globs = manifest.get(pluginDir);
    if (!globs || globs.length === 0) {
      fail(violations, pluginDir, `shipped bundled plugin has ${testFiles.length} test file(s) but is not mapped in scripts/lib/plugin-test-manifest.mjs`);
      continue;
    }
    const matchers = globs.map(globToRegExp);
    for (const testFile of testFiles) {
      if (!matchers.some((re) => re.test(testFile))) {
        fail(violations, testFile, `bundled plugin test file is not covered by scripts/lib/plugin-test-manifest.mjs globs for ${pluginDir}`);
      }
    }
  }
}
