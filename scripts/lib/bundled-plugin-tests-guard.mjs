import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fail, walk, rel, read } from './gate.mjs';
import { getPluginTestManifestMap } from './plugin-test-manifest.mjs';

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
 * Verify that every shipped bundled plugin with test files is mapped in the plugin test manifest.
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
