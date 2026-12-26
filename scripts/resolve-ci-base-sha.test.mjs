import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCiBaseSha } from './resolve-ci-base-sha.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./resolve-ci-base-sha.mjs', import.meta.url));
const REPO = 'ChisaAlter/Wisle';
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const GREEN_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OLDER_GREEN_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const NON_ANCESTOR_SHA = 'dddddddddddddddddddddddddddddddddddddddd';
const FORK_SHA = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const PR_MAIN_SHA = 'ffffffffffffffffffffffffffffffffffffffff';

test('resolveCiBaseSha returns prBaseSha for pull_request and pull_request_target', () => {
  assert.deepEqual(
    resolveCiBaseSha({
      eventName: 'pull_request',
      prBaseSha: GREEN_SHA,
      workflowFile: 'ci-core.yml',
      repo: 'ChisaAlter/Wisle',
    }),
    { baseSha: GREEN_SHA, source: 'pull_request' },
  );
  assert.deepEqual(
    resolveCiBaseSha({
      eventName: 'pull_request_target',
      prBaseSha: GREEN_SHA,
      workflowFile: 'ci-core.yml',
      repo: 'ChisaAlter/Wisle',
    }),
    { baseSha: GREEN_SHA, source: 'pull_request' },
  );
  assert.deepEqual(
    resolveCiBaseSha({ eventName: 'pull_request', prBaseSha: '' }),
    { baseSha: '', source: 'pull_request' },
  );
});

test('resolveCiBaseSha returns mergeGroupBaseSha for merge_group and empty for workflow_dispatch', () => {
  assert.deepEqual(
    resolveCiBaseSha({
      eventName: 'merge_group',
      mergeGroupBaseSha: GREEN_SHA,
      workflowFile: 'ci-core.yml',
      repo: 'ChisaAlter/Wisle',
    }),
    { baseSha: GREEN_SHA, source: 'merge_group' },
  );
  assert.deepEqual(
    resolveCiBaseSha({
      eventName: 'workflow_dispatch',
      ref: 'refs/heads/main',
      prBaseSha: GREEN_SHA,
      workflowFile: 'ci-core.yml',
      repo: 'ChisaAlter/Wisle',
      headSha: HEAD_SHA,
    }),
    { baseSha: '', source: 'workflow_dispatch' },
  );
});

test('resolveCiBaseSha picks last green ancestor on push:refs/heads/main and skips invalid candidates', () => {
  /** @type {string[]} */
  const seenEndpoints = [];
  /** @type {Array<[string, string]>} */
  const ancestryCalls = [];
  const res = resolveCiBaseSha({
    eventName: 'push',
    ref: 'refs/heads/main',
    workflowFile: 'ci-core.yml',
    repo: 'ChisaAlter/Wisle',
    headSha: HEAD_SHA,
    ghRunner: (endpoint) => {
      seenEndpoints.push(endpoint);
      return JSON.stringify({
        workflow_runs: [
          {
            conclusion: 'failure',
            event: 'push',
            head_branch: 'main',
            head_repository: { full_name: REPO },
            head_sha: '1111111111111111111111111111111111111111',
          },
          {
            conclusion: 'success',
            event: 'push',
            head_branch: 'main',
            head_repository: { full_name: REPO },
            head_sha: HEAD_SHA.toUpperCase(),
          },
          {
            conclusion: 'success',
            event: 'push',
            head_branch: 'feature/x',
            head_repository: { full_name: REPO },
            head_sha: '2222222222222222222222222222222222222222',
          },
          {
            conclusion: 'success',
            event: 'push',
            head_branch: 'main',
            head_repository: { full_name: REPO },
            head_sha: 'not-a-sha!',
          },
          {
            conclusion: 'success',
            event: 'push',
            head_branch: 'main',
            head_repository: { full_name: REPO },
            head_sha: NON_ANCESTOR_SHA,
          },
          {
            conclusion: 'success',
            event: 'push',
            head_branch: 'main',
            head_repository: { full_name: REPO },
            head_sha: GREEN_SHA,
          },
          {
            conclusion: 'success',
            event: 'push',
            head_branch: 'main',
            head_repository: { full_name: REPO },
            head_sha: OLDER_GREEN_SHA,
          },
        ],
      });
    },
    gitAncestorCheck: (ancestor, descendant) => {
      ancestryCalls.push([ancestor, descendant]);
      return ancestor === GREEN_SHA;
    },
  });

  assert.deepEqual(res, { baseSha: GREEN_SHA, source: 'last_green_main_run' });
  assert.deepEqual(seenEndpoints, [
    'repos/ChisaAlter/Wisle/actions/workflows/ci-core.yml/runs?branch=main&status=success&per_page=20',
  ]);
  assert.deepEqual(ancestryCalls, [
    [NON_ANCESTOR_SHA, HEAD_SHA],
    [GREEN_SHA, HEAD_SHA],
  ]);
});

test('resolveCiBaseSha skips pull_request and fork runs whose head_branch is main, and accepts workflow_dispatch on repo main', () => {
  /** @type {string[]} */
  const checkedShas = [];
  const res = resolveCiBaseSha({
    eventName: 'push',
    ref: 'refs/heads/main',
    workflowFile: 'ci-core.yml',
    repo: REPO,
    headSha: HEAD_SHA,
    ghRunner: () => JSON.stringify({
      workflow_runs: [
        {
          conclusion: 'success',
          event: 'pull_request',
          head_branch: 'main',
          head_repository: { full_name: REPO },
          head_sha: PR_MAIN_SHA,
        },
        {
          conclusion: 'success',
          event: 'push',
          head_branch: 'main',
          head_repository: { full_name: 'other/fork' },
          head_sha: FORK_SHA,
        },
        {
          conclusion: 'success',
          event: 'push',
          head_branch: 'main',
          head_sha: '3333333333333333333333333333333333333333',
        },
        {
          conclusion: 'success',
          event: 'workflow_dispatch',
          head_branch: 'main',
          head_repository: { full_name: REPO },
          head_sha: GREEN_SHA,
        },
      ],
    }),
    gitAncestorCheck: (ancestor) => {
      checkedShas.push(ancestor);
      return true;
    },
  });

  assert.deepEqual(res, { baseSha: GREEN_SHA, source: 'last_green_main_run' });
  assert.deepEqual(checkedShas, [GREEN_SHA]);
});

test('resolveCiBaseSha fails closed on API error, malformed JSON, no green ancestor, or missing fields', () => {
  assert.deepEqual(
    resolveCiBaseSha({
      eventName: 'push',
      ref: 'refs/heads/main',
      workflowFile: 'ci-windows.yml',
      repo: 'ChisaAlter/Wisle',
      headSha: HEAD_SHA,
      ghRunner: () => { throw new Error('HTTP 502'); },
    }),
    { baseSha: '', source: 'fallback_full_no_green_base' },
  );

  assert.deepEqual(
    resolveCiBaseSha({
      eventName: 'push',
      ref: 'refs/heads/main',
      workflowFile: 'ci-windows.yml',
      repo: 'ChisaAlter/Wisle',
      headSha: HEAD_SHA,
      ghRunner: () => 'not json{',
    }),
    { baseSha: '', source: 'fallback_full_no_green_base' },
  );

  assert.deepEqual(
    resolveCiBaseSha({
      eventName: 'push',
      ref: 'refs/heads/main',
      workflowFile: 'ci-windows.yml',
      repo: 'ChisaAlter/Wisle',
      headSha: HEAD_SHA,
      ghRunner: () => JSON.stringify({
        workflow_runs: [{
          conclusion: 'success',
          event: 'push',
          head_branch: 'main',
          head_repository: { full_name: REPO },
          head_sha: NON_ANCESTOR_SHA,
        }],
      }),
      gitAncestorCheck: () => false,
    }),
    { baseSha: '', source: 'fallback_full_no_green_base' },
  );

  assert.deepEqual(
    resolveCiBaseSha({
      eventName: 'push',
      ref: 'refs/heads/main',
      workflowFile: 'ci-windows.yml',
      repo: 'ChisaAlter/Wisle',
      headSha: '',
    }),
    { baseSha: '', source: 'fallback_full_no_green_base' },
  );

  assert.deepEqual(
    resolveCiBaseSha({
      eventName: 'push',
      ref: 'refs/heads/feature',
      workflowFile: 'ci-windows.yml',
      repo: 'ChisaAlter/Wisle',
      headSha: HEAD_SHA,
    }),
    { baseSha: '', source: 'fallback_full_no_green_base' },
  );
});

test('resolveCiBaseSha rejects unsafe workflowFile and repo values', () => {
  for (const badWorkflow of ['../ci.yml', 'sub/ci.yml', 'ci.yml;id', 'ci.txt', 'ci.yml?x=1']) {
    assert.throws(
      () => resolveCiBaseSha({ eventName: 'pull_request', workflowFile: badWorkflow }),
      /Invalid workflow file name/,
    );
  }
  for (const badRepo of ['owner', 'owner/repo/extra', '../repo', 'owner/repo;id', 'owner/..', './repo']) {
    assert.throws(
      () => resolveCiBaseSha({ eventName: 'pull_request', repo: badRepo }),
      /Invalid GitHub repository slug/,
    );
  }
});

test('CLI writes base_sha and base_source to GITHUB_OUTPUT and prints summary', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wisle-base-sha-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outputFile = join(dir, 'github_output.txt');

  const prRes = spawnSync(process.execPath, [SCRIPT_PATH, '--workflow', 'ci-core.yml'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      EVENT_NAME: 'pull_request',
      GITHUB_REF: 'refs/pull/123/merge',
      PR_BASE_SHA: GREEN_SHA,
      GITHUB_REPOSITORY: 'ChisaAlter/Wisle',
      GITHUB_OUTPUT: outputFile,
    },
  });
  assert.equal(prRes.status, 0, prRes.stderr);
  assert.match(prRes.stdout, new RegExp(GREEN_SHA));
  assert.equal(
    readFileSync(outputFile, 'utf8'),
    `base_sha=${GREEN_SHA}\nbase_source=pull_request\n`,
  );

  // CLI exits non-zero on unsafe --workflow
  const badRes = spawnSync(process.execPath, [SCRIPT_PATH, '--workflow', '../evil.yml'], {
    encoding: 'utf8',
    env: { ...process.env, EVENT_NAME: 'workflow_dispatch' },
  });
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /Invalid workflow file name/);
});
