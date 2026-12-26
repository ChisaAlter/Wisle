#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const SAFE_WORKFLOW_FILE_RE = /^[A-Za-z0-9._-]+\.(?:yml|yaml)$/;
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * @typedef {{
 *   eventName?: string,
 *   ref?: string,
 *   prBaseSha?: string,
 *   mergeGroupBaseSha?: string,
 *   workflowFile?: string,
 *   repo?: string,
 *   headSha?: string,
 *   ghRunner?: (endpoint: string) => string,
 *   gitAncestorCheck?: (ancestorSha: string, descendantSha: string) => boolean,
 * }} ResolveCiBaseShaOptions
 */

/**
 * @typedef {{
 *   baseSha: string,
 *   source:
 *     | 'pull_request'
 *     | 'merge_group'
 *     | 'workflow_dispatch'
 *     | 'last_green_main_run'
 *     | 'fallback_full_no_green_base',
 * }} ResolveCiBaseShaResult
 */

/**
 * Reject workflow filenames containing path separators, traversal, or shell metacharacters.
 * @param {string | undefined} workflowFile
 * @returns {string}
 */
function assertSafeWorkflowFile(workflowFile) {
  const value = String(workflowFile || '').trim();
  if (!value) return '';
  if (value === '.' || value === '..' || value.includes('..') || !SAFE_WORKFLOW_FILE_RE.test(value)) {
    throw new Error(`Invalid workflow file name: ${JSON.stringify(workflowFile)}`);
  }
  return value;
}

/**
 * Reject repository slugs containing unexpected characters or traversal segments.
 * @param {string | undefined} repo
 * @returns {string}
 */
function assertSafeRepo(repo) {
  const value = String(repo || '').trim();
  if (!value) return '';
  if (!SAFE_REPO_RE.test(value)) {
    throw new Error(`Invalid GitHub repository slug: ${JSON.stringify(repo)}`);
  }
  const [owner, name] = value.split('/');
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new Error(`Invalid GitHub repository slug: ${JSON.stringify(repo)}`);
  }
  return value;
}

/**
 * Invoke `gh api <endpoint>` safely without a shell.
 * @param {string} endpoint
 * @returns {string}
 */
function defaultGhRunner(endpoint) {
  const res = spawnSync('gh', ['api', endpoint], {
    encoding: 'utf8',
    shell: false,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`Failed to execute gh api: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = String(res.stderr || res.stdout || '').trim();
    throw new Error(`gh api exited with code ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  return String(res.stdout || '');
}

/**
 * Return true iff `ancestorSha` is an ancestor of `descendantSha` in git history.
 * @param {string} ancestorSha
 * @param {string} descendantSha
 * @returns {boolean}
 */
function defaultGitAncestorCheck(ancestorSha, descendantSha) {
  try {
    const res = spawnSync('git', ['merge-base', '--is-ancestor', ancestorSha, descendantSha], {
      encoding: 'utf8',
      shell: false,
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Return the trimmed `head_sha` when `rawRun` is a successful `push` or `workflow_dispatch`
 * run on `main` originating from `repo` itself; otherwise return `''`.
 * @param {unknown} rawRun
 * @param {string} repo
 * @returns {string}
 */
function getEligibleMainRunSha(rawRun, repo) {
  if (!rawRun || typeof rawRun !== 'object' || Array.isArray(rawRun)) return '';
  const run = /** @type {Record<string, unknown>} */ (rawRun);
  if (run.conclusion !== 'success' || run.head_branch !== 'main') return '';
  if (run.event !== 'push' && run.event !== 'workflow_dispatch') return '';
  const headRepo = run.head_repository;
  if (!headRepo || typeof headRepo !== 'object' || Array.isArray(headRepo)) return '';
  if (/** @type {Record<string, unknown>} */ (headRepo).full_name !== repo) return '';
  const candidate = typeof run.head_sha === 'string' ? run.head_sha.trim() : '';
  return SHA_RE.test(candidate) ? candidate : '';
}

/**
 * Pick the first green `main` workflow run whose `head_sha` is a valid strict ancestor of `headSha`.
 * Only accepts `push` or `workflow_dispatch` runs originating from `repo` itself.
 * @param {unknown} payload
 * @param {string} headSha
 * @param {string} repo
 * @param {(ancestorSha: string, descendantSha: string) => boolean} gitAncestorCheck
 * @returns {string}
 */
function pickLastGreenMainSha(payload, headSha, repo, gitAncestorCheck) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
  const runs = /** @type {{ workflow_runs?: unknown }} */ (payload).workflow_runs;
  if (!Array.isArray(runs)) return '';

  const normalizedHead = headSha.toLowerCase();
  for (const rawRun of runs) {
    const candidate = getEligibleMainRunSha(rawRun, repo);
    if (!candidate || candidate.toLowerCase() === normalizedHead) continue;
    let isAncestor = false;
    try {
      isAncestor = Boolean(gitAncestorCheck(candidate, headSha));
    } catch {
      isAncestor = false;
    }
    if (isAncestor) return candidate;
  }
  return '';
}

/**
 * Query GitHub Actions for the last green `main` workflow run that is a strict
 * ancestor of `headSha`, failing closed on missing inputs or any API error.
 * @param {{
 *   workflowFile: string,
 *   repo: string,
 *   headSha: string,
 *   ghRunner: (endpoint: string) => string,
 *   gitAncestorCheck: (ancestorSha: string, descendantSha: string) => boolean,
 * }} params
 * @returns {ResolveCiBaseShaResult}
 */
function resolvePushMainBaseSha({ workflowFile, repo, headSha, ghRunner, gitAncestorCheck }) {
  if (!workflowFile || !repo || !SHA_RE.test(headSha)) {
    return { baseSha: '', source: 'fallback_full_no_green_base' };
  }
  const endpoint = `repos/${repo}/actions/workflows/${workflowFile}/runs?branch=main&status=success&per_page=20`;
  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(ghRunner(endpoint));
  } catch {
    return { baseSha: '', source: 'fallback_full_no_green_base' };
  }
  const baseSha = pickLastGreenMainSha(payload, headSha, repo, gitAncestorCheck);
  return baseSha
    ? { baseSha, source: 'last_green_main_run' }
    : { baseSha: '', source: 'fallback_full_no_green_base' };
}

/**
 * Resolve the incremental CI diff base SHA for the current GitHub event.
 * Always fails closed to `{ baseSha: '', source: 'fallback_full_no_green_base' }`
 * when no verified green ancestor can be determined on `push:refs/heads/main`.
 * @param {ResolveCiBaseShaOptions} [options]
 * @returns {ResolveCiBaseShaResult}
 */
export function resolveCiBaseSha({
  eventName = '',
  ref = '',
  prBaseSha = '',
  mergeGroupBaseSha = '',
  workflowFile = '',
  repo = '',
  headSha = '',
  ghRunner = defaultGhRunner,
  gitAncestorCheck = defaultGitAncestorCheck,
} = {}) {
  const safeWorkflowFile = assertSafeWorkflowFile(workflowFile);
  const safeRepo = assertSafeRepo(repo);
  const normalizedEvent = String(eventName).trim();
  const normalizedRef = String(ref).trim();

  if (normalizedEvent === 'pull_request' || normalizedEvent === 'pull_request_target') {
    return { baseSha: String(prBaseSha).trim(), source: 'pull_request' };
  }
  if (normalizedEvent === 'merge_group') {
    return { baseSha: String(mergeGroupBaseSha).trim(), source: 'merge_group' };
  }
  if (normalizedEvent === 'workflow_dispatch') {
    return { baseSha: '', source: 'workflow_dispatch' };
  }
  if (normalizedEvent !== 'push' || normalizedRef !== 'refs/heads/main') {
    return { baseSha: '', source: 'fallback_full_no_green_base' };
  }
  return resolvePushMainBaseSha({
    workflowFile: safeWorkflowFile,
    repo: safeRepo,
    headSha: String(headSha).trim(),
    ghRunner,
    gitAncestorCheck,
  });
}

/**
 * Parse CLI flags (`--workflow <file>` or `--workflow=<file>`).
 * @param {string[]} argv
 * @returns {Record<string, string>}
 */
function parseFlags(argv) {
  /** @type {Record<string, string>} */
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx >= 0) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      flags[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      flags[arg.slice(2)] = 'true';
    }
  }
  return flags;
}

/**
 * @param {string[]} argv
 */
function runCli(argv) {
  const flags = parseFlags(argv);
  const env = process.env;
  const result = resolveCiBaseSha({
    eventName: env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? '',
    ref: env.GITHUB_REF ?? '',
    prBaseSha: env.PR_BASE_SHA ?? '',
    mergeGroupBaseSha: env.MERGE_GROUP_BASE_SHA ?? '',
    workflowFile: flags.workflow ?? '',
    repo: env.GITHUB_REPOSITORY ?? '',
    headSha: env.HEAD_SHA ?? env.GITHUB_SHA ?? '',
  });

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `base_sha=${result.baseSha}\nbase_source=${result.source}\n`, 'utf8');
  }
  console.log(`Resolved CI base SHA: ${result.baseSha || '(full run)'} (source=${result.source})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
