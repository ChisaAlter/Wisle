#!/usr/bin/env node
/**
 * Cross-platform fast staged pre-commit gate invoked by `.githooks/pre-commit`.
 *
 * Strictly inspects ONLY staged Git index blobs (never unstaged working-tree edits):
 * 1. Merge conflict markers on staged text blobs
 * 2. High-confidence secret leaks on staged non-test text blobs
 * 3. ESLint on staged `.js`, `.mjs`, and `.cjs` blobs via ESLint JS API (`lintText`)
 *
 * Slow full-repo checks (`docs:check`, `check:guards`, `check:generated`) live in
 * opt-in `.githooks/pre-push` and remain mandatory in CI (`ci-core` `tools`).
 *
 * Env:
 *   WISLE_SKIP_PRE_COMMIT=1 — skip locally (CI still enforces full checks).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from './lib/gate.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JS_EXT_RE = /\.(?:js|mjs|cjs)$/i;
const PROSE_EXT_RE = /\.(?:md|mdx|rst|txt)$/i;
const TEST_OR_FIXTURE_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|test-fixtures)\/|\.(?:test|spec|fixture)\.[^/]+$/i;
const REGULAR_FILE_MODES = new Set(['100644', '100755']);
const MAX_TEXT_SCAN_BYTES = 5 * 1024 * 1024;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const SECRET_IGNORE_DIRECTIVE = 'pre-commit-secret-ignore';

const CONFLICT_START_RE = new RegExp(`^${'<'.repeat(7)}(?: |\\r?$)`);
const CONFLICT_MID_RE = new RegExp(`^${'='.repeat(7)}\\r?$`);
const CONFLICT_END_RE = new RegExp(`^${'>'.repeat(7)}(?: |\\r?$)`);

/** @type {ReadonlyArray<{ id: string, pattern: RegExp }>} */
const HIGH_CONFIDENCE_SECRET_RULES = Object.freeze([
  { id: 'private-key', pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  { id: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { id: 'github-pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { id: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'slack-token', pattern: /\bxox[baprs]-[0-9]{8,}-[0-9A-Za-z-]{10,}\b/ },
  { id: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'provider-live-key', pattern: /\bsk-(?:proj-|ant-api\d+-)[A-Za-z0-9_-]{20,}\b/ },
]);

/**
 * @typedef {{ path: string, mode: string, oid: string, status: string }} StagedEntry
 * @typedef {{ file: string, line: number, marker: string }} ConflictHit
 * @typedef {{ file: string, line: number, ruleId: string }} SecretHit
 */

/**
 * Parse `git diff --cached --raw --no-abbrev --no-renames --diff-filter=ACMR -z` output.
 * @param {string} rawOutput
 * @returns {StagedEntry[]}
 */
export function parseStagedRawEntries(rawOutput) {
  if (!rawOutput) return [];
  const tokens = rawOutput.split('\0');
  /** @type {StagedEntry[]} */
  const entries = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const header = tokens[i];
    const relPath = tokens[i + 1];
    if (!header || !relPath) continue;
    const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z][0-9]*)$/.exec(header);
    if (!match) continue;
    const [, , dstMode, , dstOid, status] = match;
    if (!REGULAR_FILE_MODES.has(dstMode)) continue;
    entries.push({ path: relPath, mode: dstMode, oid: dstOid, status });
  }
  return entries;
}

/**
 * Enumerate staged regular files (added, copied, modified, or renamed targets) safely with NUL delimiters.
 * @param {string} [root]
 * @returns {StagedEntry[]}
 */
export function listStagedEntries(root = DEFAULT_ROOT) {
  const result = spawnSync(
    'git',
    ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--diff-filter=ACMR', '-z'],
    { cwd: root, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git diff --cached failed (${result.status}): ${(result.stderr || '').trim()}`);
  }
  return parseStagedRawEntries(result.stdout || '');
}

/**
 * List staged added, copied, modified, or renamed JS files from the Git index.
 * @param {string} [root]
 * @returns {string[]}
 */
export function listStagedJsFiles(root = DEFAULT_ROOT) {
  return listStagedEntries(root)
    .map((entry) => entry.path)
    .filter((relPath) => JS_EXT_RE.test(relPath));
}

/**
 * Read the exact staged blob buffer from Git's object database (never reads unstaged working-tree edits).
 * @param {string} root
 * @param {Pick<StagedEntry, 'path' | 'oid'>} entry
 * @returns {Buffer}
 */
function readStagedBlob(root, entry) {
  const args = entry.oid && !/^0+$/.test(entry.oid)
    ? ['cat-file', 'blob', entry.oid]
    : ['show', `:${entry.path}`];
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: null,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString('utf8').trim() : '';
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${stderr}`);
  }
  return result.stdout ?? Buffer.alloc(0);
}

/**
 * Detect git merge conflict markers in staged text content.
 * In Markdown/text prose files, bare `=======` lines are only flagged when paired with an open `<<<<<<<`.
 * @param {string} relPath
 * @param {string} content
 * @returns {ConflictHit[]}
 */
export function findConflictMarkers(relPath, content) {
  const lines = content.split('\n');
  const isProse = PROSE_EXT_RE.test(relPath);
  /** @type {ConflictHit[]} */
  const hits = [];
  let inConflict = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (CONFLICT_START_RE.test(line)) {
      inConflict = true;
      hits.push({ file: relPath, line: i + 1, marker: '<'.repeat(7) });
    } else if (CONFLICT_END_RE.test(line)) {
      inConflict = false;
      hits.push({ file: relPath, line: i + 1, marker: '>'.repeat(7) });
    } else if (CONFLICT_MID_RE.test(line) && (!isProse || inConflict)) {
      hits.push({ file: relPath, line: i + 1, marker: '='.repeat(7) });
    }
  }
  return hits;
}

/**
 * Detect obvious high-confidence secret tokens in staged non-test text content.
 * @param {string} relPath
 * @param {string} content
 * @returns {SecretHit[]}
 */
export function findHighConfidenceSecrets(relPath, content) {
  if (TEST_OR_FIXTURE_RE.test(relPath)) return [];
  const lines = content.split('\n');
  /** @type {SecretHit[]} */
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.includes(SECRET_IGNORE_DIRECTIVE)) continue;
    for (const rule of HIGH_CONFIDENCE_SECRET_RULES) {
      if (rule.pattern.test(line)) {
        hits.push({ file: relPath, line: i + 1, ruleId: rule.id });
        break;
      }
    }
  }
  return hits;
}

/**
 * Resolve the ESLint constructor from the target repository's `node_modules`.
 * @param {string} root
 * @returns {Promise<{ ESLint: typeof import('eslint').ESLint } | null>}
 */
async function loadRepoEslint(root) {
  const pkgAnchor = path.join(root, 'package.json');
  const eslintPkg = path.join(root, 'node_modules', 'eslint', 'package.json');
  if (!fs.existsSync(eslintPkg)) return null;
  const req = createRequire(fs.existsSync(pkgAnchor) ? pkgAnchor : eslintPkg);
  const resolved = req.resolve('eslint');
  const mod = await import(pathToFileURL(resolved).href);
  return mod?.ESLint ? mod : null;
}

/**
 * Lint staged JS/MJS/CJS blob contents using ESLint's JS API (`lintText`) so unstaged edits are never seen.
 * @param {string} root
 * @param {Array<{ path: string, text: string }>} jsItems
 * @param {{ error?: (msg: string) => void, eslintModule?: { ESLint: any } }} [options]
 * @returns {Promise<number>}
 */
async function lintStagedJsBlobs(root, jsItems, options = {}) {
  if (jsItems.length === 0) return 0;
  const logError = options.error ?? ((msg) => console.error(msg));
  const eslintMod = options.eslintModule ?? await loadRepoEslint(root);
  if (!eslintMod?.ESLint) {
    logError('[pre-commit] ESLint is not installed. Run `npm run setup` (or `npm ci`) first.');
    return 1;
  }

  const eslint = new eslintMod.ESLint({ cwd: root });
  const results = [];
  for (const item of jsItems) {
    const absPath = path.join(root, item.path);
    if (await eslint.isPathIgnored(absPath)) continue;
    const fileResults = await eslint.lintText(item.text, { filePath: absPath });
    results.push(...fileResults);
  }
  if (results.length === 0) return 0;

  const hasErrors = results.some((r) => (r.errorCount || 0) > 0 || (r.fatalErrorCount || 0) > 0);
  const hasWarnings = results.some((r) => (r.warningCount || 0) > 0);
  if (hasErrors || hasWarnings) {
    const formatter = await eslint.loadFormatter('stylish');
    const output = await formatter.format(results);
    if (output && output.trim()) logError(output.trimEnd());
  }
  return hasErrors ? 1 : 0;
}

/**
 * @param {string | undefined} value
 * @returns {boolean}
 */
function isTruthyEnv(value) {
  const norm = String(value || '').trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on';
}

/**
 * Execute fast staged-only pre-commit checks in fail-fast order.
 * @param {{
 *   root?: string,
 *   env?: NodeJS.ProcessEnv,
 *   log?: (msg: string) => void,
 *   error?: (msg: string) => void,
 *   eslintModule?: { ESLint: any },
 * }} [options]
 * @returns {Promise<number>}
 */
export async function runPreCommit(options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const env = options.env ?? process.env;
  const log = options.log ?? ((msg) => console.log(msg));
  const logError = options.error ?? ((msg) => console.error(msg));

  if (isTruthyEnv(env.WISLE_SKIP_PRE_COMMIT)) {
    log('[pre-commit] Skipped via WISLE_SKIP_PRE_COMMIT (CI remains mandatory).');
    return 0;
  }

  const stagedEntries = listStagedEntries(root);
  if (stagedEntries.length === 0) return 0;

  /** @type {ConflictHit[]} */
  const conflictHits = [];
  /** @type {SecretHit[]} */
  const secretHits = [];
  /** @type {Array<{ path: string, text: string }>} */
  const jsBlobs = [];

  for (const entry of stagedEntries) {
    const buf = readStagedBlob(root, entry);
    if (buf.includes(0)) continue;
    const isJs = JS_EXT_RE.test(entry.path);
    if (buf.length > MAX_TEXT_SCAN_BYTES && !isJs) continue;
    const text = buf.toString('utf8');
    if (buf.length <= MAX_TEXT_SCAN_BYTES) {
      conflictHits.push(...findConflictMarkers(entry.path, text));
      secretHits.push(...findHighConfidenceSecrets(entry.path, text));
    }
    if (isJs) jsBlobs.push({ path: entry.path, text });
  }

  if (conflictHits.length > 0) {
    logError(`[pre-commit] Merge conflict markers detected in staged content (${conflictHits.length}):`);
    for (const hit of conflictHits.slice(0, 20)) {
      logError(`  ${hit.file}:${hit.line} (${hit.marker})`);
    }
    return 1;
  }

  if (secretHits.length > 0) {
    logError(`[pre-commit] High-confidence secret pattern detected in staged content (${secretHits.length}):`);
    for (const hit of secretHits.slice(0, 20)) {
      logError(`  ${hit.file}:${hit.line} [${hit.ruleId}]`);
    }
    logError(`  Remove the secret or annotate intentional non-secret examples with "${SECRET_IGNORE_DIRECTIVE}".`);
    return 1;
  }

  return lintStagedJsBlobs(root, jsBlobs, { error: logError, eslintModule: options.eslintModule });
}

if (isMain(import.meta.url)) {
  runPreCommit()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`[pre-commit] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
