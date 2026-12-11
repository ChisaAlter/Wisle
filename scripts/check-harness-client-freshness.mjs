#!/usr/bin/env node
// Pre-packaging gate: verify vendor/deepseek-harness host & client built
// outputs exist and are fresh before `pack`/`dist`/`dist:mac` run.
// When official build credentials (`.dsh-build/build-stage-credentials.json` +
// `client-build-environment.json`) are present, freshness of the `host`,
// `client`, and `web` stages is verified directly by content digests via
// `verifyStageCredential` so CI cache restores and partial-stage rebuilds
// never false-fail while any host/client/web source or artifact drift fails
// closed. Without official credentials, falls back to src/ vs lib/ mtime
// comparison across both client and host packages.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createTreeIndex,
  readStageCredentials,
  verifyStageCredential,
} from '../vendor/deepseek-harness/scripts/build-stage-credentials.mjs';

const SCRIPT_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, '..');
const IGNORED_DIRS = new Set(['node_modules', '.git', '.tmp', 'tests', '__tests__']);
const TEST_FILE_RE = /\.(?:test|spec)\.[^.]+$/i;
const STAGE_CREDENTIAL_REL = join('.dsh-build', 'build-stage-credentials.json');
const BUILD_ENV_REL = join('.dsh-build', 'client-build-environment.json');
const CLIENT_FRESHNESS_STAGES = /** @type {const} */ (['host', 'client', 'web']);
const LIB_JS_OUTPUT_RE = /^(?:\.\/)?lib\/.*\.(?:js|mjs|cjs)$/i;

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
 * Collect declared JS runtime output paths from a host package.json (`exports['.']` or `main` under `lib/`).
 * @param {Record<string, any>} pkg
 * @returns {string[]}
 */
export function declaredHostOutputs(pkg) {
  /** @type {Set<string>} */
  const outputs = new Set();
  const rootExp = pkg?.exports?.['.'];
  if (typeof rootExp === 'string') {
    if (LIB_JS_OUTPUT_RE.test(rootExp)) outputs.add(rootExp);
  } else if (rootExp && typeof rootExp === 'object') {
    for (const [key, value] of Object.entries(rootExp)) {
      if (key === 'types' || typeof value !== 'string') continue;
      if (LIB_JS_OUTPUT_RE.test(value)) outputs.add(value);
    }
  }
  if (outputs.size === 0 && typeof pkg?.main === 'string' && LIB_JS_OUTPUT_RE.test(pkg.main)) {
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
 * Check one package directory's declared outputs for existence and optional mtime freshness.
 * @param {string} rootDir
 * @param {string} pkgDir
 * @param {(pkg: Record<string, any>) => string[]} resolveOutputs
 * @param {string} artifactLabel
 * @param {boolean} checkMtime
 * @param {number} toleranceMs
 * @param {string[]} problems
 */
function inspectSinglePackage(rootDir, pkgDir, resolveOutputs, artifactLabel, checkMtime, toleranceMs, problems) {
  const pkgPath = join(pkgDir, 'package.json');
  const srcDir = join(pkgDir, 'src');
  if (!existsSync(pkgPath) || !existsSync(srcDir)) return;
  /** @type {Record<string, any>} */
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    problems.push(`${relPosix(rootDir, pkgPath)}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
    return;
  }
  const outputs = resolveOutputs(pkg);
  if (outputs.length === 0) return;
  const newestSrc = checkMtime ? newestSourceFile(srcDir) : null;
  for (const relOut of outputs) {
    const outPath = resolve(pkgDir, relOut);
    if (!existsSync(outPath)) {
      problems.push(`${relPosix(rootDir, outPath)}: missing built ${artifactLabel} artifact (run npm run setup:harness)`);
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
    inspectSinglePackage(
      rootDir,
      join(clientRoot, entry.name),
      declaredClientOutputs,
      'Harness client',
      checkMtime,
      toleranceMs,
      problems,
    );
  }
}

/**
 * Check declared host package outputs (packages/<group>/<pkg> and apps/cli) in fallback mtime mode.
 * @param {string} rootDir
 * @param {string} harnessDir
 * @param {number} toleranceMs
 * @param {string[]} problems
 */
function inspectHostPackages(rootDir, harnessDir, toleranceMs, problems) {
  const packagesRoot = join(harnessDir, 'packages');
  if (existsSync(packagesRoot)) {
    for (const group of readdirSync(packagesRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!group.isDirectory() || IGNORED_DIRS.has(group.name)) continue;
      const groupDir = join(packagesRoot, group.name);
      for (const pkgEntry of readdirSync(groupDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!pkgEntry.isDirectory() || IGNORED_DIRS.has(pkgEntry.name)) continue;
        inspectSinglePackage(
          rootDir,
          join(groupDir, pkgEntry.name),
          declaredHostOutputs,
          'Harness host',
          true,
          toleranceMs,
          problems,
        );
      }
    }
  }
  const cliDir = join(harnessDir, 'apps', 'cli');
  if (existsSync(cliDir)) {
    inspectSinglePackage(
      rootDir,
      cliDir,
      declaredHostOutputs,
      'Harness host',
      true,
      toleranceMs,
      problems,
    );
  }
}

/**
 * Derive the expected public official build environment from the checkout.
 * @param {string} harnessDir
 * @param {string} rootDir
 * @returns {Record<string, string>}
 */
function expectedOfficialClientEnvironment(harnessDir, rootDir) {
  const explicit = process.env.DSH_CLIENT_COMMIT_HASH;
  let commitHash = '';
  if (explicit !== undefined && explicit !== '') {
    if (!/^[0-9a-f]{7,40}$/i.test(explicit)) {
      throw new Error(`DSH_CLIENT_COMMIT_HASH must be a Git commit hash; got ${JSON.stringify(explicit)}`);
    }
    commitHash = explicit.slice(0, 7).toLowerCase();
  } else {
    const commit = spawnSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      shell: false,
    });
    commitHash = commit.status === 0 ? commit.stdout.trim() : '';
  }
  const version = JSON.parse(readFileSync(join(harnessDir, 'package.json'), 'utf8')).version;
  return {
    DSH_CLIENT_BUILD_PROFILE: 'official',
    DSH_CLIENT_TITLE: 'Wisle',
    DSH_CLIENT_COMMIT_HASH: commitHash,
    DSH_CLIENT_VERSION: version,
  };
}

/**
 * Verify official build environment record and content-digest credentials for
 * the host and client-facing stages (`host`, `client`, `web`).
 * @param {string} harnessDir
 * @param {string} rootDir
 * @returns {Promise<string>}
 */
export async function verifyOfficialClientBuild(harnessDir, rootDir) {
  const buildRecord = join(harnessDir, BUILD_ENV_REL);
  if (!existsSync(buildRecord)) return 'official client build record is missing';
  let record;
  try {
    record = JSON.parse(readFileSync(buildRecord, 'utf8'));
  } catch {
    return 'official client build record is invalid';
  }
  const environment = record?.environment;
  if (environment?.DSH_CLIENT_BUILD_PROFILE !== 'official') return 'client build is not official';
  if (environment?.DSH_CLIENT_TITLE !== 'Wisle') return 'client build title is not official';
  const expected = expectedOfficialClientEnvironment(harnessDir, rootDir);
  const recordedKeys = Object.keys(environment).sort().join(',');
  if (recordedKeys !== Object.keys(expected).sort().join(',')) {
    return 'client build environment has a different set of public values';
  }
  for (const [name, value] of Object.entries(expected)) {
    if (environment[name] !== value) return `client build is stale for ${name}`;
  }
  const persisted = readStageCredentials(harnessDir);
  if (!persisted) return 'build stage credentials are missing or invalid';
  const index = createTreeIndex(harnessDir);
  /** @type {string[]} */
  const stale = [];
  try {
    for (const stage of CLIENT_FRESHNESS_STAGES) {
      const ok = await verifyStageCredential(harnessDir, stage, persisted, expected, {}, index);
      if (!ok) stale.push(stage);
    }
  } catch (error) {
    return `build credentials could not be verified (${error instanceof Error ? error.message : String(error)})`;
  }
  if (stale.length > 0) return `build stages are stale: ${stale.join(', ')}`;
  return '';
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
  const verifyOfficialBuild = options.verifyOfficialBuild ?? verifyOfficialClientBuild;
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
  } else {
    inspectHostPackages(rootDir, harnessDir, toleranceMs, problems);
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
