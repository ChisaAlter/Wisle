#!/usr/bin/env node
// Pre-packaging gate: verify vendor/deepseek-harness/packages/client/* built
// outputs exist and are fresh before `pack`/`dist`/`dist:mac` run.
// When official build credentials (`.dsh-build/build-stage-credentials.json` +
// `client-build-environment.json`) are present, freshness is verified by content
// digests via `officialBuildReason` so CI cache restores (where checkout resets
// src/ mtimes newer than cached lib/) never false-fail. Without official
// credentials, falls back to src/ vs lib/ mtime comparison.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { officialBuildReason } from './prestart-ensure.mjs';

const SCRIPT_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, '..');
const IGNORED_DIRS = new Set(['node_modules', '.git', '.tmp', 'tests', '__tests__']);
const TEST_FILE_RE = /\.(?:test|spec)\.[^.]+$/i;
const STAGE_CREDENTIAL_REL = join('.dsh-build', 'build-stage-credentials.json');
const BUILD_ENV_REL = join('.dsh-build', 'client-build-environment.json');

/**
 * @param {string} root
 * @param {string} target
 * @returns {string}
 */
function relPosix(root, target) {
  return relative(root, target).split(sep).join('/');
}

/**
 * Collect declared JS runtime output paths from a client package.json.
 * @param {Record<string, any>} pkg
 * @returns {string[]}
 */
export function declaredClientOutputs(pkg) {
  /** @type {Set<string>} */
  const outputs = new Set();
  const clientExp = pkg?.exports?.['./client'];
  if (typeof clientExp === 'string') {
    outputs.add(clientExp);
  } else if (clientExp && typeof clientExp === 'object') {
    for (const [key, value] of Object.entries(clientExp)) {
      if (key === 'types' || typeof value !== 'string') continue;
      if (/\.(?:js|mjs|cjs)$/i.test(value)) outputs.add(value);
    }
  }
  if (outputs.size === 0 && typeof pkg?.main === 'string' && /\.(?:js|mjs|cjs)$/i.test(pkg.main)) {
    outputs.add(pkg.main);
  }
  return [...outputs].sort();
}

/**
 * Find the newest source file under `srcDir` (excluding test files).
 * @param {string} srcDir
 * @returns {{ file: string, mtimeMs: number } | null}
 */
function newestSourceFile(srcDir) {
  /** @type {{ file: string, mtimeMs: number } | null} */
  let newest = null;
  /** @param {string} dir */
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) visit(full);
        continue;
      }
      if (!entry.isFile() || TEST_FILE_RE.test(entry.name)) continue;
      const mtimeMs = statSync(full).mtimeMs;
      if (!newest || mtimeMs > newest.mtimeMs) {
        newest = { file: full, mtimeMs };
      }
    }
  };
  visit(srcDir);
  return newest;
}

/**
 * Check whether both official build credential files exist under `harnessDir`.
 * @param {string} harnessDir
 * @returns {boolean}
 */
function hasOfficialBuildCredentials(harnessDir) {
  return existsSync(join(harnessDir, STAGE_CREDENTIAL_REL))
    && existsSync(join(harnessDir, BUILD_ENV_REL));
}

/**
 * Check declared client output existence (and optional mtime freshness when no credentials exist).
 * @param {string} rootDir
 * @param {string} clientRoot
 * @param {boolean} checkMtime
 * @param {number} toleranceMs
 * @param {string[]} problems
 */
function inspectClientPackages(rootDir, clientRoot, checkMtime, toleranceMs, problems) {
  for (const entry of readdirSync(clientRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const pkgDir = join(clientRoot, entry.name);
    const pkgPath = join(pkgDir, 'package.json');
    const srcDir = join(pkgDir, 'src');
    if (!existsSync(pkgPath) || !existsSync(srcDir)) continue;
    /** @type {Record<string, any>} */
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch (error) {
      problems.push(`${relPosix(rootDir, pkgPath)}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    const outputs = declaredClientOutputs(pkg);
    if (outputs.length === 0) continue;
    const newestSrc = checkMtime ? newestSourceFile(srcDir) : null;
    for (const relOut of outputs) {
      const outPath = resolve(pkgDir, relOut);
      if (!existsSync(outPath)) {
        problems.push(`${relPosix(rootDir, outPath)}: missing built Harness client artifact (run npm run setup:harness)`);
        continue;
      }
      if (!newestSrc) continue;
      const outMtimeMs = statSync(outPath).mtimeMs;
      if (newestSrc.mtimeMs - outMtimeMs > toleranceMs) {
        problems.push(
          `${relPosix(rootDir, outPath)}: stale built artifact older than ${relPosix(rootDir, newestSrc.file)} (run npm run setup:harness)`,
        );
      }
    }
  }
}

/**
 * Inspect `vendor/deepseek-harness/packages/client/*` and return freshness problems.
 * @param {string} [rootDir]
 * @param {{
 *   harnessDir?: string,
 *   toleranceMs?: number,
 *   verifyOfficialBuild?: (harnessDir: string, rootDir: string) => Promise<string>,
 * }} [options]
 * @returns {Promise<string[]>}
 */
export async function checkHarnessClientFreshness(rootDir = DEFAULT_ROOT, options = {}) {
  const harnessDir = options.harnessDir ?? join(rootDir, 'vendor', 'deepseek-harness');
  const toleranceMs = options.toleranceMs ?? 0;
  const verifyOfficialBuild = options.verifyOfficialBuild ?? officialBuildReason;
  const clientRoot = join(harnessDir, 'packages', 'client');
  /** @type {string[]} */
  const problems = [];
  if (!existsSync(clientRoot)) {
    problems.push(`missing Harness client packages directory: ${relPosix(rootDir, clientRoot)} (run npm run setup:harness)`);
    return problems;
  }
  const useCredentials = hasOfficialBuildCredentials(harnessDir);
  inspectClientPackages(rootDir, clientRoot, !useCredentials, toleranceMs, problems);
  if (useCredentials) {
    const reason = await verifyOfficialBuild(harnessDir, rootDir);
    if (reason) {
      problems.push(`${relPosix(rootDir, harnessDir)}: ${reason} (run npm run setup:harness)`);
    }
  }
  return problems;
}

/**
 * Fail-closed wrapper for packaging entrypoints.
 * @param {string} [rootDir]
 * @param {{
 *   harnessDir?: string,
 *   toleranceMs?: number,
 *   verifyOfficialBuild?: (harnessDir: string, rootDir: string) => Promise<string>,
 * }} [options]
 */
export async function assertHarnessClientFreshness(rootDir = DEFAULT_ROOT, options = {}) {
  const problems = await checkHarnessClientFreshness(rootDir, options);
  if (problems.length > 0) {
    const preview = problems.slice(0, 10).map((line) => `  - ${line}`).join('\n');
    const extra = problems.length > 10 ? `\n  ... and ${problems.length - 10} more` : '';
    throw new Error(
      `Harness client freshness gate failed (${problems.length} issue(s)); run \`npm run setup:harness\` before packaging:\n${preview}${extra}`,
    );
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const targetRoot = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_ROOT;
    await assertHarnessClientFreshness(targetRoot);
    console.log('check-harness-client-freshness: ok');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
