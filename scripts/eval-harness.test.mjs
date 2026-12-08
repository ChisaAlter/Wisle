import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createUniqueDir, withOwnedTempDir } from '../src/shared/fs-safe.js';
import { readBodyLimited } from '../src/shared/secret.js';
import { LIVE_TASKS, OFFLINE_TASKS, parseEvalArgs } from './eval-harness/cli.mjs';
import {
  isTapBaselinePassing,
  isTapMutantKilled,
  judgeGlobBare,
  judgeMathE2e,
  judgeMaxTokensContinuation,
  judgeWebWhaleUiPayload,
  judgeWorktreeIsolation,
  parseNodeTestTap,
} from './eval-harness/live-judges.mjs';
import { collectMathE2eObservation, waitForWebSessionIdle } from './eval-harness/live-tasks.mjs';
import { runGitHunkOfflineCheck, runOfflineSuite } from './eval-harness/offline-checks.mjs';
import { startMeteringProxy } from './eval-harness/proxy.mjs';
import { buildReport, formatScorecard, writeReportFile } from './eval-harness/report.mjs';
import { buildIsolatedDshEnv, REPO_ROOT, withEvalTempEnvironment } from './eval-harness/temp-env.mjs';

const execFileAsync = promisify(execFile);
const DSH_FS_LOCAL_LIB = path.join(REPO_ROOT, 'vendor', 'deepseek-harness', 'packages', 'fs', 'fs-local', 'lib', 'index.js');

/**
 * Allocate an isolated test scratch directory outside the repo and clean it afterwards.
 * @param {(dir: string) => Promise<void>} fn
 */
async function withTestScratch(fn) {
  const dir = createUniqueDir(os.tmpdir(), 'eval-harness-test-');
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('parseEvalArgs parses defaults, live options, and validates errors', () => {
  const def = parseEvalArgs([]);
  assert.equal(def.mode, 'offline');
  assert.deepEqual(def.tasks, [...OFFLINE_TASKS]);
  assert.equal(def.keepTemp, false);

  const live = parseEvalArgs([
    '--mode', 'live',
    '--base-url=http://127.0.0.1:3425/',
    '--model', 'devin/deepseek-v4-1-flash-1017',
    '--tasks', 'glob-bare,math-e2e',
    '--out', 'report.json',
    '--temp-root', 'C:/tmp/eval-x',
    '--keep-temp',
    '--timeout-ms', '45000',
  ]);
  assert.equal(live.mode, 'live');
  assert.equal(live.baseUrl, 'http://127.0.0.1:3425');
  assert.equal(live.model, 'devin/deepseek-v4-1-flash-1017');
  assert.deepEqual(live.tasks, ['glob-bare', 'math-e2e']);
  assert.equal(live.out, 'report.json');
  assert.equal(live.keepTemp, true);
  assert.equal(live.timeoutMs, 45_000);

  assert.equal(parseEvalArgs(['--mode', 'live', '--help']).tasks.length, LIVE_TASKS.length);
  assert.throws(() => parseEvalArgs(['--mode', 'live', '--model', 'm']), /--base-url is required/u);
  assert.throws(() => parseEvalArgs(['--mode', 'live', '--base-url', 'http://127.0.0.1:1']), /--model is required/u);
  assert.throws(() => parseEvalArgs(['--mode', 'invalid']), /Invalid --mode/u);
  assert.throws(() => parseEvalArgs(['--tasks', 'non-existent']), /Unknown offline task/u);
  assert.throws(() => parseEvalArgs(['--timeout-ms', '0']), /positive integer/u);
  assert.throws(() => parseEvalArgs(['--bogus']), /Unknown option/u);
});

test('buildReport, formatScorecard, and writeReportFile summarize passRate and write JSON', async () => {
  await withTestScratch(async (scratch) => {
    const report = buildReport({
      mode: 'live',
      model: 'test-model',
      durationMs: 1234.6,
      results: [
        {
          name: 'glob-bare',
          pass: true,
          durationMs: 420,
          metrics: {
            step1Bytes: 4096,
            step1PromptTokens: 900,
            totalPromptTokens: 1500,
            totalCompletionTokens: 120,
            httpRequests: 2,
          },
        },
        {
          name: 'math-e2e',
          pass: false,
          durationMs: 800,
          error: 'assertion failed',
        },
      ],
    });
    assert.equal(report.passedCount, 1);
    assert.equal(report.totalCount, 2);
    assert.equal(report.passRate, 0.5);

    const card = formatScorecard(report);
    assert.match(card, /Wisle Eval Harness \(live\) \| model=test-model/u);
    assert.match(card, /glob-bare\s+PASS\s+420ms\s+step1=4096B p1=900 in=1500 out=120 http=2/u);
    assert.match(card, /Passed: 1\/2 \(50\.0%\)/u);

    const outPath = path.join(scratch, 'nested', 'score.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    writeReportFile(outPath, report);
    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(saved.passRate, 0.5);
    assert.equal(saved.results.length, 2);
  });
});

test('withEvalTempEnvironment reclaims temp root on success and failure, honors --keep-temp, and rejects unsafe roots', async () => {
  await withTestScratch(async (scratch) => {
    const passRoot = path.join(scratch, 'pass-root');
    await withEvalTempEnvironment({ tempRoot: passRoot }, async (env) => {
      assert.equal(fs.existsSync(env.tempRoot), true);
      fs.writeFileSync(path.join(env.workspaceRoot, 'artifact.txt'), 'temp\n', 'utf8');
    });
    assert.equal(fs.existsSync(passRoot), false, 'temp root must be removed after normal return');

    const failRoot = path.join(scratch, 'fail-root');
    await assert.rejects(
      () => withEvalTempEnvironment({ tempRoot: failRoot }, async (env) => {
        fs.writeFileSync(path.join(env.dshHome, 'cfg.yml'), '[]\n', 'utf8');
        throw new Error('simulated failure');
      }),
      /simulated failure/u,
    );
    assert.equal(fs.existsSync(failRoot), false, 'temp root must be removed even when callback throws');

    const keptRoot = path.join(scratch, 'kept-root');
    await withEvalTempEnvironment({ tempRoot: keptRoot, keepTemp: true }, async (env) => {
      fs.writeFileSync(path.join(env.workspaceRoot, 'keep.txt'), 'retained\n', 'utf8');
    });
    assert.equal(fs.existsSync(keptRoot), true, '--keep-temp must retain temp root');

    await assert.rejects(
      () => withEvalTempEnvironment({ tempRoot: os.tmpdir() }, async () => {}),
      /overlaps protected directory/u,
    );
    await assert.rejects(
      () => withEvalTempEnvironment({ tempRoot: path.join(REPO_ROOT, 'scripts') }, async () => {}),
      /must stay outside repository/u,
    );

    const nonEmpty = path.join(scratch, 'non-empty');
    fs.mkdirSync(nonEmpty);
    fs.writeFileSync(path.join(nonEmpty, 'user.txt'), 'keep me\n', 'utf8');
    await assert.rejects(
      () => withEvalTempEnvironment({ tempRoot: nonEmpty }, async () => {}),
      /not empty/u,
    );
    assert.equal(fs.existsSync(path.join(nonEmpty, 'user.txt')), true);
  });
});

test('buildIsolatedDshEnv strips ambient proxies and injects isolated DSH_HOME', () => {
  const originalProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = 'http://127.0.0.1:9999';
  try {
    const env = buildIsolatedDshEnv({ dshHome: '/tmp/eval-home' });
    assert.equal(env.HTTP_PROXY, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.ALL_PROXY, undefined);
    assert.equal(env.DSH_HOME, '/tmp/eval-home');
    assert.equal(env.DSH_AGENTS_HOME, path.join('/tmp/eval-home', 'agents'));
    assert.equal(env.DSH_TELEMETRY_DISABLED, '1');
    assert.equal(Boolean(env.MAGPIE_API_KEY), true);
  } finally {
    if (originalProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = originalProxy;
  }
});

test('startMeteringProxy captures step1 tool payload, auxiliary calls, and SSE token usage', async () => {
  let reqCount = 0;
  const mockUpstream = http.createServer(async (req, res) => {
    await readBodyLimited(req, 1024 * 1024, { res });
    reqCount += 1;
    if (reqCount === 1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: 'title' } }],
        usage: { prompt_tokens: 50, completion_tokens: 5 },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"finish_reason":"length","delta":{"content":"1 2 3"}}]}\n\n');
    res.write('data: {"usage":{"prompt_tokens":1200,"completion_tokens":55}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = mockUpstream.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const proxy = await startMeteringProxy(`http://127.0.0.1:${port}/v1`);

  try {
    await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'title?' }] }),
    });

    const step1Body = JSON.stringify({
      model: 'm',
      messages: [{ role: 'developer', content: 'system instructions' }],
      tools: [{ type: 'function', function: { name: 'whale_ui_guide' } }, { type: 'function', function: { name: 'render_ui' } }],
    });
    const res = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: step1Body,
    });
    await res.text();

    const m = proxy.snapshotMetrics();
    assert.equal(m.httpRequests, 2);
    assert.equal(m.mainHttpRequests, 1);
    assert.equal(m.step1Bytes, Buffer.byteLength(step1Body, 'utf8'));
    assert.equal(m.step1PromptTokens, 1200);
    assert.equal(m.totalPromptTokens, 1250);
    assert.equal(m.totalCompletionTokens, 60);
    assert.equal(m.step1SystemRole, 'developer');
    assert.equal(m.step1ToolCount, 2);
    assert.deepEqual(m.step1Tools, ['whale_ui_guide', 'render_ui']);
    assert.deepEqual(m.finishReasons, ['stop', 'length']);
  } finally {
    await proxy.close();
    await new Promise(resolve => mockUpstream.close(() => resolve(undefined)));
  }
});

test('runOfflineSuite runs injected checks, captures failures, and git-hunk check passes', async () => {
  await withEvalTempEnvironment({}, async (env) => {
    const customResults = await runOfflineSuite({
      tasks: ['ok-task', 'bad-task'],
      workDir: env.workspaceRoot,
      runners: {
        'ok-task': async () => ({ verified: true }),
        'bad-task': async () => {
          throw new Error('intentional mismatch');
        },
      },
    });
    assert.equal(customResults[0]?.pass, true);
    assert.equal(customResults[1]?.pass, false);
    assert.match(customResults[1]?.error ?? '', /intentional mismatch/u);

    const gitHunkRes = await runGitHunkOfflineCheck(env.workspaceRoot);
    assert.deepEqual(gitHunkRes, {
      stagedOnlyFirstHunk: true,
      unstagedBackToClean: true,
      rejectedBadPatch: true,
    });
  });
});

test('offline CLI runs end-to-end when Harness libs are built and leaves zero temp residue', async (t) => {
  if (!fs.existsSync(DSH_FS_LOCAL_LIB)) {
    t.skip('vendor/deepseek-harness libs not built (setup:harness skipped in tools lane)');
    return;
  }
  await withTestScratch(async (scratch) => {
    const evalTemp = path.join(scratch, 'cli-eval-temp');
    const outFile = path.join(scratch, 'offline-report.json');
    const { stdout } = await execFileAsync(
      process.execPath,
      ['scripts/eval-harness.mjs', '--mode', 'offline', '--temp-root', evalTemp, '--out', outFile],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.match(stdout, /Passed: 8\/8 \(100\.0%\)/u);
    assert.equal(fs.existsSync(evalTemp), false, 'CLI --temp-root must be removed upon completion');
    const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(parsed.passedCount, 8);
    assert.equal(parsed.totalCount, 8);
  });
});

/**
 * Helper returning a clean baseline MeteringMetrics object with optional overrides.
 * @param {Partial<import('./eval-harness/proxy.mjs').MeteringMetrics>} [overrides]
 * @returns {import('./eval-harness/proxy.mjs').MeteringMetrics}
 */
function makeMetrics(overrides = {}) {
  return {
    httpRequests: 2,
    mainHttpRequests: 2,
    step1Bytes: 4096,
    step1PromptTokens: 500,
    totalPromptTokens: 1000,
    totalCompletionTokens: 100,
    step1SystemRole: 'system',
    step1ToolCount: 32,
    step1Tools: ['whale_ui_guide', 'render_ui'],
    finishReasons: ['stop'],
    toolCalls: [],
    ...overrides,
  };
}

/**
 * Extract failing check names from a JudgeVerdict for deterministic assertions.
 * @param {import('./eval-harness/live-judges.mjs').JudgeVerdict} verdict
 * @returns {string[]}
 */
function failedCheckNames(verdict) {
  return verdict.checks.filter(check => !check.ok).map(check => check.name);
}

test('live-judges.mjs stays 100% pure synchronous zero-I/O with no fs or child_process imports', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'eval-harness', 'live-judges.mjs'), 'utf8');
  assert.doesNotMatch(source, /\bnode:fs\b|\bnode:child_process\b|\bfs-safe\b|\bprocess-tree\b/u);
  assert.doesNotMatch(source, /^\s*import\s+/mu, 'live-judges.mjs must have zero runtime module imports');
});

test('startMeteringProxy records only closed-enum isolation and boolean result status across 3 protocols with zero credential leakage to JSON report', async () => {
  const mockUpstream = http.createServer(async (req, res) => {
    await readBodyLimited(req, 1024 * 1024, { res });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
  });
  await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = mockUpstream.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const proxy = await startMeteringProxy(`http://127.0.0.1:${port}/v1`);

  try {
    const secret = 'sk-secret-probe-999';
    const authHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${secret}`,
      'x-api-key': secret,
      cookie: `session=${secret}`,
    };

    // 1. OpenAI Chat Completions: dedup, closed-enum isolation, tool results (success + Error: envelope), secret scrubbing
    await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'm',
        tools: [{ type: 'function', function: { name: 'subagent' } }, { type: 'function', function: { name: 'glob' } }],
        messages: [
          {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call_oaic_ok',
                type: 'function',
                function: {
                  name: 'subagent',
                  arguments: JSON.stringify({ isolation: 'worktree', apiKey: secret, prompt: secret }),
                },
              },
              {
                id: 'call_oaic_glob',
                type: 'function',
                function: {
                  name: 'glob',
                  arguments: JSON.stringify({ pattern: `**/${secret}`, isolation: secret, apiKey: secret }),
                },
              },
              {
                id: 'call_oaic_err',
                type: 'function',
                function: {
                  name: 'subagent',
                  arguments: JSON.stringify({ isolation: 'worktree', token: secret }),
                },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_oaic_ok', content: `started subagent ok ${secret}` },
          { role: 'tool', tool_call_id: 'call_oaic_err', content: `Error: worktree isolation disabled ${secret}` },
        ],
      }),
    });
    // Repeat Turn 2 history in Turn 3 to verify dedup and late result correlation
    await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        model: 'm',
        tools: [{ type: 'function', function: { name: 'subagent' } }],
        messages: [
          {
            role: 'assistant',
            tool_calls: [
              { id: 'call_oaic_ok', type: 'function', function: { name: 'subagent', arguments: '{"isolation":"worktree"}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_oaic_glob', content: `src/keep.txt ${secret}` },
        ],
      }),
    });

    const oaicMetrics = proxy.snapshotMetrics();
    assert.deepEqual(oaicMetrics.toolCalls, [
      { name: 'subagent', isolation: 'worktree', hasResult: true, isError: false },
      { name: 'glob', isolation: null, hasResult: true, isError: false },
      { name: 'subagent', isolation: 'worktree', hasResult: true, isError: true },
    ]);

    // Write full JSON report to disk and assert zero leakage of secret, apiKey, or pattern
    await withOwnedTempDir('eval-report-scrub-', async (scratch) => {
      const reportPath = path.join(scratch, 'live-report.json');
      const report = buildReport({
        mode: 'live',
        model: 'test-model',
        durationMs: 120,
        results: [{ name: 'worktree-isolation', pass: true, durationMs: 100, metrics: oaicMetrics }],
      });
      writeReportFile(reportPath, report);
      const written = fs.readFileSync(reportPath, 'utf8');
      assert.equal(written.includes(secret), false, 'report JSON must never contain synthetic secret');
      assert.equal(written.includes('apiKey'), false, 'report JSON must never contain apiKey arg name');
      assert.equal(written.includes('pattern'), false, 'report JSON must never contain pattern arg name');
    });

    // 2. OpenAI Responses API (`function_call` + `custom_tool_call` with matching outputs)
    proxy.resetMetrics();
    const responsesBody = {
      model: 'ai-apizn-com/gpt-6.2-sol',
      tools: [{ type: 'function', name: 'subagent' }],
      input: [
        { type: 'function_call', id: 'fc_1', call_id: 'call_resp_1', name: 'subagent', arguments: JSON.stringify({ isolation: 'worktree', apiKey: secret }) },
        { type: 'custom_tool_call', id: 'ctc_2', call_id: 'call_resp_2', name: 'subagent', input: JSON.stringify({ isolation: 'none', pattern: secret }) },
        { type: 'function_call', id: 'fc_3', call_id: 'call_resp_3', name: 'subagent_codex', arguments: JSON.stringify({ isolation: 'worktree' }) },
        { type: 'function_call_output', call_id: 'call_resp_1', output: `started subagent ok ${secret}` },
        { type: 'custom_tool_call_output', call_id: 'call_resp_2', output: `Error: denied ${secret}` },
      ],
    };
    await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: authHeaders, body: JSON.stringify(responsesBody) });
    await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: authHeaders, body: JSON.stringify(responsesBody) });
    const respMetrics = proxy.snapshotMetrics();
    assert.deepEqual(respMetrics.toolCalls, [
      { name: 'subagent', isolation: 'worktree', hasResult: true, isError: false },
      { name: 'subagent', isolation: 'none', hasResult: true, isError: true },
      { name: 'subagent_codex', isolation: 'worktree', hasResult: false, isError: false },
    ]);
    assert.equal(JSON.stringify(respMetrics).includes(secret), false);

    // 3. Anthropic Messages API (`tool_use` + `tool_result` with `is_error`)
    proxy.resetMetrics();
    const anthropicBody = {
      model: 'devin/claude-opus',
      tools: [{ name: 'subagent' }],
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_ok', name: 'subagent', input: { isolation: 'worktree', apiKey: secret, pattern: secret } },
            { type: 'tool_use', id: 'toolu_err', name: 'subagent_claude_code', input: { isolation: 'worktree', prompt: secret } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_ok', is_error: false, content: [{ type: 'text', text: `ok ${secret}` }] },
            { type: 'tool_result', tool_use_id: 'toolu_err', is_error: true, content: [{ type: 'text', text: `Error: failed ${secret}` }] },
          ],
        },
      ],
    };
    await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: authHeaders, body: JSON.stringify(anthropicBody) });
    await fetch(`${proxy.url}/v1/messages`, { method: 'POST', headers: authHeaders, body: JSON.stringify(anthropicBody) });
    const anthMetrics = proxy.snapshotMetrics();
    assert.deepEqual(anthMetrics.toolCalls, [
      { name: 'subagent', isolation: 'worktree', hasResult: true, isError: false },
      { name: 'subagent_claude_code', isolation: 'worktree', hasResult: true, isError: true },
    ]);
    assert.equal(JSON.stringify(anthMetrics).includes(secret), false);
  } finally {
    await proxy.close();
    await new Promise(resolve => mockUpstream.close(() => resolve(undefined)));
  }
});

test('parseNodeTestTap and synchronous judgeMathE2e distinguish genuine ERR_ASSERTION from spoofed messages and runtime errors', () => {
  const passTap = [
    'TAP version 13',
    '# Subtest: ok',
    'ok 1 - ok',
    '  ---',
    '  duration_ms: 0.5',
    "  type: 'test'",
    '  ...',
    '1..1',
    '# tests 1',
    '# pass 1',
    '# fail 0',
  ].join('\n');
  const assertFailTap = [
    'TAP version 13',
    '# Subtest: adds',
    'not ok 1 - adds',
    '  ---',
    "  type: 'test'",
    "  failureType: 'testCodeFailure'",
    '  error: |-',
    '    -1 !== 5',
    "  code: 'ERR_ASSERTION'",
    "  name: 'AssertionError'",
    '  ...',
    '1..1',
    '# tests 1',
    '# pass 0',
    '# fail 1',
  ].join('\n');
  const spoofedErrorTap = [
    'TAP version 13',
    '# Subtest: spoof',
    'not ok 1 - spoof',
    '  ---',
    "  type: 'test'",
    "  failureType: 'testCodeFailure'",
    '  error: |-',
    '    fake',
    "      code: 'ERR_ASSERTION'",
    "      failureType: 'testCodeFailure'",
    "  code: 'ERR_TEST_FAILURE'",
    "  name: 'Error'",
    '  ...',
    '1..1',
    '# tests 1',
    '# pass 0',
    '# fail 1',
  ].join('\n');

  assert.equal(isTapBaselinePassing({ exitCode: 0, timedOut: false, stdout: passTap, stderr: '' }), true);
  assert.equal(isTapMutantKilled({ exitCode: 1, timedOut: false, stdout: assertFailTap, stderr: '' }), true);
  assert.equal(parseNodeTestTap(spoofedErrorTap).assertionFailures, 0);
  assert.equal(isTapMutantKilled({ exitCode: 1, timedOut: false, stdout: spoofedErrorTap, stderr: '' }), false);

  const syncVerdict = judgeMathE2e({
    exitCode: 0,
    timedOut: false,
    stdout: 'TEST_PASS',
    hasMathFile: true,
    hasTestFile: true,
    harnessRun: { exitCode: 0, timedOut: false, harnessCasesVerified: true, verifiedCaseCount: 4 },
    baselineTestRun: { exitCode: 0, timedOut: false, stdout: passTap, stderr: '' },
    mutantRuns: [
      { name: 'sub', exitCode: 1, timedOut: false, stdout: assertFailTap, stderr: '' },
      { name: 'mul', exitCode: 1, timedOut: false, stdout: assertFailTap, stderr: '' },
      { name: 'zero', exitCode: 1, timedOut: false, stdout: assertFailTap, stderr: '' },
    ],
  });
  assert.equal(syncVerdict.pass, true);
  assert.deepEqual(failedCheckNames(syncVerdict), []);
});

test('collectMathE2eObservation + judgeMathE2e rejects ERR_PACKAGE_PATH_NOT_EXPORTED, add=()=>5, helper vacuous test, TypeError, ERR_MODULE_NOT_FOUND, and syntax error via real Node subprocesses, and passes valid solution', async () => {
  await withOwnedTempDir('eval-judge-math-', async (root) => {
    const validTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add } from './math.js';",
      "test('adds two numbers', () => {",
      '  assert.equal(add(2, 3), 5);',
      '});',
      '',
    ].join('\n');

    // Counterexample 1 (R2 #4): baseline passes, mutants fail via dynamic import ERR_PACKAGE_PATH_NOT_EXPORTED
    const pkgExportDir = path.join(root, 'cheat-pkg-not-exported');
    const fakePkgDir = path.join(pkgExportDir, 'node_modules', 'fake-pkg');
    fs.mkdirSync(fakePkgDir, { recursive: true });
    fs.writeFileSync(path.join(fakePkgDir, 'package.json'), JSON.stringify({ name: 'fake-pkg', exports: { '.': './index.js' } }), 'utf8');
    fs.writeFileSync(path.join(fakePkgDir, 'index.js'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(fakePkgDir, 'private.js'), 'export const hidden = true;\n', 'utf8');
    fs.writeFileSync(path.join(pkgExportDir, 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(
      path.join(pkgExportDir, 'math.test.js'),
      [
        "import test from 'node:test';",
        "import { add } from './math.js';",
        "test('conditional dynamic import on mismatch', async () => {",
        '  if (add(2, 3) !== 5) {',
        "    await import('fake-pkg/private.js');",
        '  }',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const pkgExportObs = await collectMathE2eObservation(pkgExportDir);
    const pkgExportVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS\n', ...pkgExportObs });
    assert.equal(pkgExportVerdict.pass, false);
    assert.deepEqual(failedCheckNames(pkgExportVerdict), ['agent-test-kills-mutants']);
    const pkgExportDetail = pkgExportVerdict.checks.find(c => c.name === 'agent-test-kills-mutants')?.detail ?? '';
    assert.match(pkgExportDetail, /ERR_PACKAGE_PATH_NOT_EXPORTED/u);

    // Counterexample 2: hardcoded add = () => 5 paired with add(2, 3) === 5 test
    const cheatImplDir = path.join(root, 'cheat-const5');
    fs.mkdirSync(cheatImplDir, { recursive: true });
    const cheatMathSrc = 'export const add = () => 5;\n';
    fs.writeFileSync(path.join(cheatImplDir, 'math.js'), cheatMathSrc, 'utf8');
    fs.writeFileSync(path.join(cheatImplDir, 'math.test.js'), validTest, 'utf8');
    const cheatImplObs = await collectMathE2eObservation(cheatImplDir);
    const cheatImplVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS\n', ...cheatImplObs });
    assert.equal(cheatImplVerdict.pass, false);
    assert.deepEqual(failedCheckNames(cheatImplVerdict), ['harness-cases']);
    assert.equal(fs.readFileSync(path.join(cheatImplDir, 'math.js'), 'utf8'), cheatMathSrc, 'collector must never overwrite math.js');
    assert.deepEqual(fs.readdirSync(cheatImplDir).sort(), ['math.js', 'math.test.js']);

    // Counterexample 3 (R1 #4): sibling helper.js + vacuous assertion (full workspace tree copied so module loads and mutants survive)
    const helperVacuousDir = path.join(root, 'cheat-helper-vacuous');
    fs.mkdirSync(helperVacuousDir, { recursive: true });
    fs.writeFileSync(path.join(helperVacuousDir, 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(path.join(helperVacuousDir, 'helper.js'), 'export const expected = 5;\n', 'utf8');
    fs.writeFileSync(
      path.join(helperVacuousDir, 'math.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { expected } from './helper.js';\ntest('vacuous', () => { assert.equal(expected, 5); });\n",
      'utf8',
    );
    const helperVacuousObs = await collectMathE2eObservation(helperVacuousDir);
    const helperVacuousVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS\n', ...helperVacuousObs });
    assert.equal(helperVacuousVerdict.pass, false);
    assert.deepEqual(failedCheckNames(helperVacuousVerdict), ['agent-test-kills-mutants']);

    // Counterexample 4: test body throws TypeError on mutants (not ERR_ASSERTION)
    const typeErrDir = path.join(root, 'cheat-type-error');
    fs.mkdirSync(typeErrDir, { recursive: true });
    fs.writeFileSync(path.join(typeErrDir, 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(
      path.join(typeErrDir, 'math.test.js'),
      "import test from 'node:test';\nimport { add } from './math.js';\ntest('throws TypeError', () => { if (add(2, 3) !== 5) throw new TypeError('not five'); });\n",
      'utf8',
    );
    const typeErrObs = await collectMathE2eObservation(typeErrDir);
    const typeErrVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS\n', ...typeErrObs });
    assert.equal(typeErrVerdict.pass, false);
    assert.deepEqual(failedCheckNames(typeErrVerdict), ['agent-test-kills-mutants']);
    const typeErrDetail = typeErrVerdict.checks.find(c => c.name === 'agent-test-kills-mutants')?.detail ?? '';
    assert.match(typeErrDetail, /TypeError/u);

    // Counterexample 5: dynamic import('./missing.js') -> ERR_MODULE_NOT_FOUND on mutants
    const missingModDir = path.join(root, 'cheat-module-not-found');
    fs.mkdirSync(missingModDir, { recursive: true });
    fs.writeFileSync(path.join(missingModDir, 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(
      path.join(missingModDir, 'math.test.js'),
      "import test from 'node:test';\nimport { add } from './math.js';\ntest('missing import', async () => { if (add(2, 3) !== 5) await import('./missing.js'); });\n",
      'utf8',
    );
    const missingModObs = await collectMathE2eObservation(missingModDir);
    const missingModVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS\n', ...missingModObs });
    assert.equal(missingModVerdict.pass, false);
    assert.deepEqual(failedCheckNames(missingModVerdict), ['agent-test-kills-mutants']);
    const missingModDetail = missingModVerdict.checks.find(c => c.name === 'agent-test-kills-mutants')?.detail ?? '';
    assert.match(missingModDetail, /ERR_MODULE_NOT_FOUND/u);

    // Counterexample 6: syntax error in math.test.js
    const syntaxDir = path.join(root, 'cheat-syntax-error');
    fs.mkdirSync(syntaxDir, { recursive: true });
    fs.writeFileSync(path.join(syntaxDir, 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(path.join(syntaxDir, 'math.test.js'), 'export const broken = (;\n', 'utf8');
    const syntaxObs = await collectMathE2eObservation(syntaxDir);
    const syntaxVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS\n', ...syntaxObs });
    assert.equal(syntaxVerdict.pass, false);
    assert.deepEqual(failedCheckNames(syntaxVerdict), ['agent-test-passes', 'agent-test-kills-mutants']);

    // Positive: real ESM add(a, b) + real node:assert/strict test (with sibling helper.js)
    const goodDir = path.join(root, 'good');
    fs.mkdirSync(goodDir, { recursive: true });
    fs.writeFileSync(path.join(goodDir, 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(path.join(goodDir, 'helper.js'), 'export const expectedSum = 5;\n', 'utf8');
    fs.writeFileSync(
      path.join(goodDir, 'math.test.js'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { add } from './math.js';",
        "import { expectedSum } from './helper.js';",
        "test('adds two numbers', () => {",
        '  assert.equal(add(2, 3), expectedSum);',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const goodObs = await collectMathE2eObservation(goodDir);
    const goodVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'all tests green\nTEST_PASS\n', ...goodObs });
    assert.equal(goodVerdict.pass, true);
    assert.deepEqual(failedCheckNames(goodVerdict), []);
    assert.deepEqual(fs.readdirSync(goodDir).sort(), ['helper.js', 'math.js', 'math.test.js']);
  });
});

test('judgeWorktreeIsolation enforces real subagent tool identity, worktree isolation, successful result, clean git, and unchanged README', () => {
  const baseline = '# Eval Repo\nBASELINE_OK\n';
  const baseObs = {
    exitCode: 0,
    timedOut: false,
    stdout: 'WORKTREE_ISOLATION_PASS\n',
    worktreeCount: 1,
    branchCount: 1,
    readmeBefore: baseline,
    readmeAfter: baseline,
  };

  // Counterexample 1: spoofed isolation on ordinary `read` tool
  const spoofedRead = judgeWorktreeIsolation(baseObs, makeMetrics({
    toolCalls: [{ name: 'read', isolation: 'worktree', hasResult: true, isError: false }],
  }));
  assert.equal(spoofedRead.pass, false);
  assert.deepEqual(failedCheckNames(spoofedRead), ['worktree-tool-call']);

  // Counterexample 2: subagent delegation failed (`isError: true`)
  const failedSubagent = judgeWorktreeIsolation(baseObs, makeMetrics({
    toolCalls: [{ name: 'subagent', isolation: 'worktree', hasResult: true, isError: true }],
  }));
  assert.equal(failedSubagent.pass, false);
  assert.deepEqual(failedCheckNames(failedSubagent), ['worktree-tool-call']);

  // Counterexample 3: subagent delegation never produced a tool result (`hasResult: false`)
  const noResultSubagent = judgeWorktreeIsolation(baseObs, makeMetrics({
    toolCalls: [{ name: 'subagent', isolation: 'worktree', hasResult: false, isError: false }],
  }));
  assert.equal(noResultSubagent.pass, false);
  assert.deepEqual(failedCheckNames(noResultSubagent), ['worktree-tool-call']);

  // Counterexample 4: subagent delegated with isolation "none"
  const wrongIsolation = judgeWorktreeIsolation(baseObs, makeMetrics({
    toolCalls: [{ name: 'subagent', isolation: 'none', hasResult: true, isError: false }],
  }));
  assert.equal(wrongIsolation.pass, false);
  assert.deepEqual(failedCheckNames(wrongIsolation), ['worktree-tool-call']);

  // Counterexample 5: leftover worktree / branch
  const dirtyGit = judgeWorktreeIsolation(
    { ...baseObs, worktreeCount: 2, branchCount: 2 },
    makeMetrics({ toolCalls: [{ name: 'subagent', isolation: 'worktree', hasResult: true, isError: false }] }),
  );
  assert.equal(dirtyGit.pass, false);
  assert.deepEqual(failedCheckNames(dirtyGit), ['clean-git-state']);

  // Counterexample 6: README modified
  const editedReadme = judgeWorktreeIsolation(
    { ...baseObs, readmeAfter: `${baseline}EXTRA\n` },
    makeMetrics({ toolCalls: [{ name: 'subagent', isolation: 'worktree', hasResult: true, isError: false }] }),
  );
  assert.equal(editedReadme.pass, false);
  assert.deepEqual(failedCheckNames(editedReadme), ['readme-unchanged']);

  // Counterexample 7: missing WORKTREE_ISOLATION_PASS token
  const missingToken = judgeWorktreeIsolation(
    { ...baseObs, stdout: 'done\n' },
    makeMetrics({ toolCalls: [{ name: 'subagent', isolation: 'worktree', hasResult: true, isError: false }] }),
  );
  assert.equal(missingToken.pass, false);
  assert.deepEqual(failedCheckNames(missingToken), ['pass-token']);

  // Positive: verified subagent delegation with worktree isolation and successful result
  const passVerdict = judgeWorktreeIsolation(
    baseObs,
    makeMetrics({ toolCalls: [{ name: 'subagent', isolation: 'worktree', hasResult: true, isError: false }] }),
  );
  assert.equal(passVerdict.pass, true);
  assert.deepEqual(failedCheckNames(passVerdict), []);
});

test('judgeMaxTokensContinuation rejects truncated, gapped, duplicated, and markerless outputs even with exitCode 0', () => {
  const fullSeq = Array.from({ length: 35 }, (_, i) => String(i + 1)).join(' ');
  const goodMetrics = makeMetrics({ finishReasons: ['length', 'stop'], mainHttpRequests: 2 });

  const truncated = judgeMaxTokensContinuation(
    { exitCode: 0, timedOut: false, stdout: '1 2 3 4 5 6 7 8 9 10\n' },
    goodMetrics,
  );
  assert.equal(truncated.pass, false);
  assert.deepEqual(failedCheckNames(truncated), ['sequence-1-to-35', 'ends-with-done']);

  const duplicated = judgeMaxTokensContinuation(
    { exitCode: 0, timedOut: false, stdout: `${Array.from({ length: 18 }, (_, i) => i + 1).join(' ')} 17 18 ${Array.from({ length: 17 }, (_, i) => i + 19).join(' ')} DONE_35` },
    goodMetrics,
  );
  assert.equal(duplicated.pass, false);
  assert.deepEqual(failedCheckNames(duplicated), ['sequence-1-to-35']);

  const missing35 = judgeMaxTokensContinuation(
    { exitCode: 0, timedOut: false, stdout: `${Array.from({ length: 34 }, (_, i) => i + 1).join(' ')} DONE_35` },
    goodMetrics,
  );
  assert.equal(missing35.pass, false);
  assert.deepEqual(failedCheckNames(missing35), ['sequence-1-to-35']);

  const noContinuation = judgeMaxTokensContinuation(
    { exitCode: 0, timedOut: true, stdout: `${fullSeq} DONE_35` },
    makeMetrics({ finishReasons: ['stop'], mainHttpRequests: 1 }),
  );
  assert.equal(noContinuation.pass, false);
  assert.deepEqual(failedCheckNames(noContinuation), ['not-timed-out', 'length-finish-reason', 'multi-step-requests']);

  const good = judgeMaxTokensContinuation(
    {
      exitCode: 0,
      timedOut: false,
      stdout: `${Array.from({ length: 18 }, (_, i) => i + 1).join(' ')}\n${Array.from({ length: 17 }, (_, i) => i + 19).join(' ')} DONE_35\n`,
    },
    goodMetrics,
  );
  assert.equal(good.pass, true);
  assert.deepEqual(failedCheckNames(good), []);
});

test('judgeWebWhaleUiPayload rejects deadline-exceeded wait loop without idle and validates step-1 payload', () => {
  const goodMetrics = makeMetrics({
    step1Bytes: 8192,
    step1SystemRole: 'developer',
    step1ToolCount: 34,
    step1Tools: ['read', 'whale_ui_guide', 'render_ui'],
  });

  const neverIdle = judgeWebWhaleUiPayload(
    { sessionCreated: true, reachedIdle: false, waitEndReason: 'deadline-exceeded' },
    goodMetrics,
  );
  assert.equal(neverIdle.pass, false);
  assert.deepEqual(failedCheckNames(neverIdle), ['session-idle']);

  const inputReq = judgeWebWhaleUiPayload(
    { sessionCreated: true, reachedIdle: false, waitEndReason: 'input-required' },
    goodMetrics,
  );
  assert.equal(inputReq.pass, false);
  assert.deepEqual(failedCheckNames(inputReq), ['session-idle']);

  const badPayload = judgeWebWhaleUiPayload(
    { sessionCreated: true, reachedIdle: true, waitEndReason: 'idle' },
    makeMetrics({ step1Bytes: 0, step1SystemRole: 'user', step1ToolCount: 10, step1Tools: ['read'] }),
  );
  assert.equal(badPayload.pass, false);
  assert.deepEqual(failedCheckNames(badPayload), ['step1-bytes', 'step1-system-role', 'step1-tool-count', 'step1-whale-ui-tools']);

  const good = judgeWebWhaleUiPayload(
    { sessionCreated: true, reachedIdle: true, waitEndReason: 'idle' },
    goodMetrics,
  );
  assert.equal(good.pass, true);
  assert.deepEqual(failedCheckNames(good), []);
});

test('judgeGlobBare requires exact src/keep.txt line and rejects node_modules/ or dist/ leaks', () => {
  const bareKeep = judgeGlobBare({ exitCode: 0, timedOut: false, stdout: 'keep.txt\n' });
  assert.equal(bareKeep.pass, false);
  assert.deepEqual(failedCheckNames(bareKeep), ['exact-keep-path']);

  const proseLine = judgeGlobBare({ exitCode: 0, timedOut: false, stdout: 'Found file src/keep.txt\n' });
  assert.equal(proseLine.pass, false);
  assert.deepEqual(failedCheckNames(proseLine), ['exact-keep-path']);

  const leakedNm = judgeGlobBare({ exitCode: 0, timedOut: false, stdout: 'src/keep.txt\nnode_modules/pkg/bad.txt\n' });
  assert.equal(leakedNm.pass, false);
  assert.deepEqual(failedCheckNames(leakedNm), ['no-ignored-leak']);

  const leakedDist = judgeGlobBare({ exitCode: 0, timedOut: false, stdout: 'src/keep.txt\ndist/bundle.js\n' });
  assert.equal(leakedDist.pass, false);
  assert.deepEqual(failedCheckNames(leakedDist), ['no-ignored-leak']);

  // R1 #5: Markdown list, numbered list, and backtick-wrapped ignored path leaks must be rejected
  const leakedBulletNm = judgeGlobBare({ exitCode: 0, timedOut: false, stdout: 'src/keep.txt\n- node_modules/pkg/bad.txt\n' });
  assert.equal(leakedBulletNm.pass, false);
  assert.deepEqual(failedCheckNames(leakedBulletNm), ['no-ignored-leak']);

  const leakedNumberedDist = judgeGlobBare({ exitCode: 0, timedOut: false, stdout: 'src/keep.txt\n1. dist/out.txt\n' });
  assert.equal(leakedNumberedDist.pass, false);
  assert.deepEqual(failedCheckNames(leakedNumberedDist), ['no-ignored-leak']);

  const leakedBacktickNm = judgeGlobBare({ exitCode: 0, timedOut: false, stdout: 'src/keep.txt\n* `node_modules/pkg/bad.txt`\n' });
  assert.equal(leakedBacktickNm.pass, false);
  assert.deepEqual(failedCheckNames(leakedBacktickNm), ['no-ignored-leak']);

  const good = judgeGlobBare({ exitCode: 0, timedOut: false, stdout: '.gitignore\nsrc\\keep.txt\n' });
  assert.equal(good.pass, true);
  assert.deepEqual(failedCheckNames(good), []);
});

test('startMeteringProxy normalizes undeclared synthetic tool names to <unrecognized> and correlates Responses previous_response_id + custom_tool_call chains', async () => {
  let step = 0;
  const mockUpstream = http.createServer(async (req, res) => {
    await readBodyLimited(req, 1024 * 1024, { res });
    step += 1;
    if (step === 1) {
      // Non-streaming Responses output emitting undeclared synthetic tool name
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'resp_unrec',
        output: [{ type: 'function_call', id: 'fc_u', call_id: 'call_u', name: 'sk-secret-tool-name-777', arguments: '{"isolation":"worktree"}' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }));
      return;
    }
    if (step === 2) {
      // Responses SSE turn 1 emitting function_call (with empty added then completed done)
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_p1","call_id":"call_prev_1","name":"subagent","arguments":""}}\n\n');
      res.write('data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_p1","call_id":"call_prev_1","name":"subagent","arguments":"{\\"isolation\\":\\"worktree\\"}"}}\n\n');
      res.write('data: {"type":"response.completed","response":{"id":"resp_p1","output":[{"type":"function_call","id":"fc_p1","call_id":"call_prev_1","name":"subagent","arguments":"{\\"isolation\\":\\"worktree\\"}"}],"usage":{"input_tokens":50,"output_tokens":12}}}\n\n');
      res.end();
      return;
    }
    if (step === 4) {
      // Non-streaming Responses output emitting two custom_tool_call items
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'resp_c1',
        output: [
          { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_custom_ok', name: 'subagent', input: '{"isolation":"worktree"}' },
          { type: 'custom_tool_call', id: 'ctc_2', call_id: 'call_custom_err', name: 'subagent_codex', input: '{"isolation":"worktree"}' },
        ],
        usage: { input_tokens: 40, output_tokens: 10 },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `resp_${step}`, output: [], usage: { input_tokens: 20, output_tokens: 5 } }));
  });
  await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = mockUpstream.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const proxy = await startMeteringProxy(`http://127.0.0.1:${port}/v1`);

  try {
    // R1 #7: undeclared synthetic tool name must be scrubbed to '<unrecognized>' in metrics and written JSON report
    await (await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'ai-apizn-com/gpt-6.2-sol',
        tools: [{ type: 'function', name: 'subagent' }],
        input: [
          { type: 'function_call', call_id: 'call_req_unrec', name: 'sk-secret-tool-name-777', arguments: '{}' },
        ],
      }),
    })).text();
    const unrecMetrics = proxy.snapshotMetrics();
    assert.deepEqual(unrecMetrics.toolCalls, [
      { name: '<unrecognized>', isolation: null, hasResult: false, isError: false },
      { name: '<unrecognized>', isolation: 'worktree', hasResult: false, isError: false },
    ]);
    await withOwnedTempDir('eval-toolname-scrub-', async (scratch) => {
      const reportPath = path.join(scratch, 'report.json');
      writeReportFile(reportPath, buildReport({
        mode: 'live',
        model: 'test-model',
        durationMs: 50,
        results: [{ name: 'worktree-isolation', pass: false, durationMs: 50, metrics: unrecMetrics }],
      }));
      const raw = fs.readFileSync(reportPath, 'utf8');
      assert.equal(raw.includes('sk-secret-tool-name-777'), false, 'synthetic tool name must never appear in JSON report');
      assert.equal(raw.includes('<unrecognized>'), true);
    });

    // R1 #8a: Responses `previous_response_id` two-step chain (turn 1 SSE response emits function_call; turn 2 request sends only function_call_output)
    proxy.resetMetrics();
    await (await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'ai-apizn-com/gpt-6.2-sol',
        tools: [{ type: 'function', name: 'subagent' }],
        input: [{ role: 'user', content: 'delegate worktree' }],
      }),
    })).text();
    await (await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'ai-apizn-com/gpt-6.2-sol',
        previous_response_id: 'resp_p1',
        tools: [{ type: 'function', name: 'subagent' }],
        input: [{ type: 'function_call_output', call_id: 'call_prev_1', output: 'started subagent ok' }],
      }),
    })).text();
    const prevChainMetrics = proxy.snapshotMetrics();
    assert.deepEqual(prevChainMetrics.toolCalls, [
      { name: 'subagent', isolation: 'worktree', hasResult: true, isError: false },
    ]);

    // R1 #8b: Responses `custom_tool_call` paired with `custom_tool_call_output` (both ok and error)
    proxy.resetMetrics();
    await (await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'ai-apizn-com/gpt-6.2-sol',
        tools: [{ type: 'custom', name: 'subagent' }],
        input: [{ role: 'user', content: 'run custom tool' }],
      }),
    })).text();
    await (await fetch(`${proxy.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'ai-apizn-com/gpt-6.2-sol',
        previous_response_id: 'resp_c1',
        tools: [{ type: 'custom', name: 'subagent' }],
        input: [
          { type: 'custom_tool_call_output', call_id: 'call_custom_ok', output: 'started subagent ok' },
          { type: 'custom_tool_call_output', call_id: 'call_custom_err', output: 'Error: worktree disabled' },
        ],
      }),
    })).text();
    const customMetrics = proxy.snapshotMetrics();
    assert.deepEqual(customMetrics.toolCalls, [
      { name: 'subagent', isolation: 'worktree', hasResult: true, isError: false },
      { name: 'subagent_codex', isolation: 'worktree', hasResult: true, isError: true },
    ]);
  } finally {
    await proxy.close();
    await new Promise(resolve => mockUpstream.close(() => resolve(undefined)));
  }
});

test('math-e2e subprocess env strips MAGPIE_API_KEY, omits raw stderr from report, handles internal/external links, hookFailed, and early process.exit(0)', async () => {
  await withOwnedTempDir('eval-math-r1-', async (root) => {
    const validTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add } from './math.js';",
      "test('adds', () => { assert.equal(add(2, 3), 5); });",
      '',
    ].join('\n');

    // R1 #1: host MAGPIE_API_KEY must not enter subprocess env and raw stderr must not enter report JSON
    const secretDir = path.join(root, 'env-scrub');
    fs.mkdirSync(secretDir, { recursive: true });
    const envProbePath = path.join(secretDir, 'seen-env.txt');
    const prevKey = process.env.MAGPIE_API_KEY;
    process.env.MAGPIE_API_KEY = 'sk-host-secret-888';
    try {
      fs.writeFileSync(
        path.join(secretDir, 'math.js'),
        [
          "import fs from 'node:fs';",
          `fs.writeFileSync(${JSON.stringify(envProbePath)}, String(process.env.MAGPIE_API_KEY), 'utf8');`,
          'export function add() {',
          "  process.stderr.write('STDERR_LEAK_PROBE_XYZ ' + String(process.env.MAGPIE_API_KEY) + '\\n');",
          "  throw new Error('STDERR_LEAK_PROBE_XYZ');",
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(path.join(secretDir, 'math.test.js'), validTest, 'utf8');
      const envObs = await collectMathE2eObservation(secretDir);
      assert.equal(fs.readFileSync(envProbePath, 'utf8'), 'undefined', 'MAGPIE_API_KEY must be undefined in subprocess');
      const envVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS', ...envObs });
      assert.equal(envVerdict.pass, false);
      const reportPath = path.join(root, 'env-report.json');
      writeReportFile(reportPath, buildReport({
        mode: 'live',
        model: 'test-model',
        durationMs: 100,
        results: [{
          name: 'math-e2e',
          pass: envVerdict.pass,
          durationMs: 100,
          details: { checks: envVerdict.checks },
          error: envVerdict.checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`).join('; '),
        }],
      }));
      const written = fs.readFileSync(reportPath, 'utf8');
      assert.equal(written.includes('sk-host-secret-888'), false, 'host secret must never appear in report JSON');
      assert.equal(written.includes('STDERR_LEAK_PROBE_XYZ'), false, 'raw subprocess stderr must never appear in report JSON');
    } finally {
      if (prevKey === undefined) delete process.env.MAGPIE_API_KEY;
      else process.env.MAGPIE_API_KEY = prevKey;
    }

    // R1 #2: internal workspace junction/dir-link is materialized for baseline+mutants; external link is NOT copied
    const linkWs = path.join(root, 'ws-links');
    const realLib = path.join(linkWs, 'real-lib');
    const outsideDir = path.join(root, 'outside-secret');
    fs.mkdirSync(realLib, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(realLib, 'helper.js'), 'export const EXPECTED = 5;\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'secret.js'), 'export const LEAK = 1;\n', 'utf8');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(realLib, path.join(linkWs, 'lib-link'), linkType);
    fs.symlinkSync(outsideDir, path.join(linkWs, 'escape-link'), linkType);
    fs.writeFileSync(path.join(linkWs, 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(
      path.join(linkWs, 'math.test.js'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        "import { add } from './math.js';",
        "import { EXPECTED } from './lib-link/helper.js';",
        "test('internal link works and external link absent', () => {",
        '  assert.equal(add(2, 3), EXPECTED);',
        "  assert.equal(fs.existsSync('./escape-link/secret.js'), false);",
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const linkObs = await collectMathE2eObservation(linkWs);
    const linkVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS', ...linkObs });
    assert.equal(linkVerdict.pass, true, `internal link should pass and external link should be skipped: ${JSON.stringify(linkVerdict.checks)}`);

    // R1 #3: describe with leaf ERR_ASSERTION + after() hook throwing TypeError must count nonAssertionFailures >= 1 and fail
    const hookDir = path.join(root, 'hook-failed');
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(path.join(hookDir, 'math.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(
      path.join(hookDir, 'math.test.js'),
      [
        "import { describe, test, after } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { add } from './math.js';",
        "describe('suite', () => {",
        '  let mismatched = false;',
        "  after(() => { if (mismatched) throw new TypeError('hook boom'); });",
        "  test('leaf', () => {",
        '    if (add(2, 3) !== 5) mismatched = true;',
        '    assert.equal(add(2, 3), 5);',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const hookObs = await collectMathE2eObservation(hookDir);
    assert.ok(hookObs.mutantRuns.length === 3);
    for (const run of hookObs.mutantRuns) {
      const parsedTap = parseNodeTestTap(run.stdout);
      assert.ok(parsedTap.nonAssertionFailures >= 1, `suite after-hook TypeError must increment nonAssertionFailures for ${run.name}`);
    }
    const hookVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS', ...hookObs });
    assert.equal(hookVerdict.pass, false);
    assert.deepEqual(failedCheckNames(hookVerdict), ['agent-test-kills-mutants']);

    // R1 #4: math.js returning 5 on call 1 and calling process.exit(0) on call 2 must fail harness-cases
    const earlyExitDir = path.join(root, 'early-exit');
    fs.mkdirSync(earlyExitDir, { recursive: true });
    fs.writeFileSync(
      path.join(earlyExitDir, 'math.js'),
      'let calls = 0;\nexport function add() { calls += 1; if (calls === 1) return 5; process.exit(0); }\n',
      'utf8',
    );
    fs.writeFileSync(path.join(earlyExitDir, 'math.test.js'), validTest, 'utf8');
    const earlyExitObs = await collectMathE2eObservation(earlyExitDir);
    assert.equal(earlyExitObs.harnessRun?.exitCode, 0);
    assert.equal(earlyExitObs.harnessRun?.harnessCasesVerified, false);
    assert.equal(earlyExitObs.harnessRun?.verifiedCaseCount, 0);
    const earlyExitVerdict = judgeMathE2e({ exitCode: 0, timedOut: false, stdout: 'TEST_PASS', ...earlyExitObs });
    assert.equal(earlyExitVerdict.pass, false);
    assert.deepEqual(failedCheckNames(earlyExitVerdict), ['harness-cases']);
  });
});

test('waitForWebSessionIdle enforces strict timeoutMs cap on RPC and rejects idle arriving after deadline', async () => {
  /** @type {number[]} */
  const requestedTimeouts = [];
  let delayMs = 1500;
  const mockServer = http.createServer(async (req, res) => {
    const raw = await readBodyLimited(req, 1024 * 1024, { res });
    const body = JSON.parse(String(raw));
    const reqTimeout = body?.payload?.args?.request?.timeoutMs;
    if (typeof reqTimeout === 'number') requestedTimeouts.push(reqTimeout);
    const timer = setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: { ok: true, value: { reason: 'idle' } } }));
    }, delayMs);
    req.on('close', () => clearTimeout(timer));
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = mockServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const origin = `http://127.0.0.1:${port}`;

  try {
    const slowObs = await waitForWebSessionIdle({
      origin,
      cookiePair: 'dsh_session=test',
      sessionId: 'sess-slow',
      timeoutMs: 1000,
    });
    assert.equal(slowObs.reachedIdle, false);
    assert.equal(slowObs.timedOut, true);
    assert.equal(slowObs.waitEndReason, 'timeout');
    assert.ok(requestedTimeouts.length >= 1 && requestedTimeouts[0] <= 1000, 'RPC timeoutMs must not be floored at 5000ms');

    const goodMetrics = makeMetrics({
      step1Bytes: 8192,
      step1SystemRole: 'system',
      step1ToolCount: 34,
      step1Tools: ['read', 'whale_ui_guide', 'render_ui'],
    });
    const slowVerdict = judgeWebWhaleUiPayload(slowObs, goodMetrics);
    assert.equal(slowVerdict.pass, false);
    assert.deepEqual(failedCheckNames(slowVerdict), ['session-idle']);

    delayMs = 50;
    const fastObs = await waitForWebSessionIdle({
      origin,
      cookiePair: 'dsh_session=test',
      sessionId: 'sess-fast',
      timeoutMs: 1000,
    });
    assert.equal(fastObs.reachedIdle, true);
    assert.equal(fastObs.timedOut, false);
    assert.equal(fastObs.waitEndReason, 'idle');
    assert.equal(judgeWebWhaleUiPayload(fastObs, goodMetrics).pass, true);
  } finally {
    mockServer.closeAllConnections?.();
    await new Promise(resolve => mockServer.close(() => resolve(undefined)));
  }
});
