#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readPin, DEFAULT_REPO } = require('../src/shared/harness-upstream.js');
const { syncHarness } = require('../src/shared/harness-sync.js');
const {
  discoverUpstreamReleases,
  classifyWisleDryRun,
  assignTriagePriority,
  formatWisleTriageIssue,
  upsertTriageIssue,
} = require('../src/shared/harness-triage.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UPSTREAM_REMOTE = 'upstream-harness';
const NON_DESTRUCTIVE_ERROR_CODES = new Set([
  'GITHUB_RATE_LIMIT',
  'GITHUB_NETWORK_ERROR',
  'GITHUB_TRANSIENT_ERROR',
  'GIT_NETWORK_ERROR',
]);

/**
 * @typedef {{
 *   ref?: string,
 *   json: boolean,
 *   markdown: boolean,
 *   outJson?: string,
 *   outMd?: string,
 *   createIssue: boolean,
 *   nonDestructive: boolean,
 * }} TriageCliArgs
 */

/**
 * @param {string[]} argv
 * @returns {TriageCliArgs}
 */
function parseArgs(argv) {
  /** @type {TriageCliArgs} */
  const parsed = { json: false, markdown: false, createIssue: false, nonDestructive: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--ref') {
      parsed.ref = argv[++i];
      if (!parsed.ref) throw new Error('--ref requires a tag value');
      continue;
    }
    if (token === '--json') { parsed.json = true; continue; }
    if (token === '--markdown') { parsed.markdown = true; continue; }
    if (token === '--out-json') { parsed.outJson = argv[++i]; continue; }
    if (token === '--out-md') { parsed.outMd = argv[++i]; continue; }
    if (token === '--create-issue') { parsed.createIssue = true; continue; }
    if (token === '--non-destructive') { parsed.nonDestructive = true; continue; }
    throw new Error(`unknown argument: ${token}`);
  }
  return parsed;
}

/**
 * @param {string} root
 * @param {{ repo: string, ref: string, sha: string }} pin
 */
function ensurePinCommitPresent(root, pin) {
  const check = spawnSync('git', ['cat-file', '-e', `${pin.sha}^{commit}`], { cwd: root, encoding: 'utf8' });
  if (check.status === 0) return;
  const remotesResult = spawnSync('git', ['remote'], { cwd: root, encoding: 'utf8' });
  const remotes = String(remotesResult.stdout || '').split(/\r?\n/).map((line) => line.trim());
  const source = remotes.includes(UPSTREAM_REMOTE) ? UPSTREAM_REMOTE : (pin.repo || DEFAULT_REPO);
  const fetched = spawnSync('git', ['fetch', '--no-tags', source, pin.ref], { cwd: root, encoding: 'utf8' });
  if (fetched.error || fetched.status !== 0) {
    const detail = (fetched.error ? fetched.error.message : (fetched.stderr || fetched.stdout || '')).trim().slice(0, 300);
    const err = /** @type {Error & { code: string }} */ (
      new Error(`git fetch --no-tags ${source} ${pin.ref} failed (status ${fetched.status ?? 'null'}): ${detail}`)
    );
    err.code = 'GIT_NETWORK_ERROR';
    throw err;
  }
}

/**
 * @param {string} filePath
 * @param {string} content
 */
function writeOutputFile(filePath, content) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, 'utf8');
}

/**
 * @param {import('../src/shared/harness-triage.js').UpstreamCandidate} candidate
 * @param {{ repo: string, ref: string, sha: string, npm: string }} pin
 * @param {{ createIssue: boolean, repository: string, token?: string }} issueOpts
 */
async function evaluateCandidate(candidate, pin, issueOpts) {
  const rawDryRun = /** @type {{
    status: string,
    conflicts?: string[],
    changedFiles?: string[],
    baseDivergence?: Array<{ status: string, path: string }>,
  }} */ (syncHarness({
    root: ROOT,
    args: { mode: 'sync', ref: candidate.ref, sha: candidate.sha, dryRun: true },
    quiet: true,
  }));
  const conflicts = rawDryRun.conflicts || [];
  const changedFiles = rawDryRun.changedFiles || [];
  const baseDivergence = rawDryRun.baseDivergence || [];
  const classification = classifyWisleDryRun({ conflicts, changedFiles });
  const priority = assignTriagePriority({
    prerelease: candidate.prerelease,
    releaseName: candidate.releaseName,
    releaseBody: candidate.releaseBody,
    classification,
  });
  const issue = formatWisleTriageIssue({
    candidate,
    pin,
    classification,
    priority,
    baseDivergenceCount: baseDivergence.length,
  });
  let issueResult = null;
  if (issueOpts.createIssue) {
    if (!issueOpts.repository || !issueOpts.token) {
      throw new Error('--create-issue requires GITHUB_REPOSITORY and GH_TOKEN (or GITHUB_TOKEN)');
    }
    issueResult = await upsertTriageIssue({
      repository: issueOpts.repository,
      token: issueOpts.token,
      marker: issue.marker,
      title: issue.title,
      body: issue.body,
    });
  }
  return {
    candidate,
    pin,
    dryRun: { status: rawDryRun.status, changedFiles, conflicts, baseDivergence },
    classification,
    priority,
    issue: { title: issue.title, marker: issue.marker, body: issue.body, result: issueResult },
  };
}

/**
 * @param {TriageCliArgs} args
 * @param {{ ref: string, sha: string, npm: string, repo: string }} pin
 * @param {Array<Awaited<ReturnType<typeof evaluateCandidate>>>} reports
 */
function emitOutputs(args, pin, reports) {
  const jsonPayload = `${JSON.stringify({ pin, count: reports.length, reports }, null, 2)}\n`;
  const mdPayload = reports.length > 0
    ? `${reports.map((entry) => entry.issue.body).join('\n---\n\n')}\n`
    : `No newer upstream tags found beyond ${pin.ref} (${pin.sha.slice(0, 12)}).\n`;
  if (args.outJson) writeOutputFile(args.outJson, jsonPayload);
  if (args.outMd) writeOutputFile(args.outMd, mdPayload);
  process.stdout.write(args.markdown ? mdPayload : jsonPayload);
}

/**
 * @param {string[]} argv
 */
async function main(argv) {
  const args = parseArgs(argv);
  const targetRef = args.ref || (process.env.TARGET_REF || '').trim() || undefined;
  const token = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim() || undefined;
  const repository = (process.env.GITHUB_REPOSITORY || '').trim();
  const pin = readPin(ROOT);

  try {
    const candidates = await discoverUpstreamReleases({ repoUrl: pin.repo, pin, targetRef, token });
    if (candidates.length > 0) {
      ensurePinCommitPresent(ROOT, pin);
    }
    const reports = [];
    for (const candidate of candidates) {
      reports.push(await evaluateCandidate(candidate, pin, { createIssue: args.createIssue, repository, token }));
    }
    emitOutputs(args, pin, reports);
  } catch (error) {
    const code = /** @type {{ code?: string }} */ (error)?.code || '';
    if (args.nonDestructive && NON_DESTRUCTIVE_ERROR_CODES.has(code)) {
      console.error(`triage warning (${code}): ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 0;
      return;
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`triage-upstream: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
