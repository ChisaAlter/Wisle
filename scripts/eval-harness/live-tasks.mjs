/**
 * Live Magpie evaluation tasks executing real compiled `vendor/deepseek-harness/apps/cli/lib/bin.js`
 * against the local metering proxy under an isolated `DSH_HOME` and scrubbed environment.
 * @module scripts/eval-harness/live-tasks
 */

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { withOwnedTempDir } from '../../src/shared/fs-safe.js';
import { killProcessTree, spawnTreeOptions } from '../../src/shared/process-tree.js';
import {
  formatFailedChecks,
  judgeGlobBare,
  judgeMathE2e,
  judgeMaxTokensContinuation,
  judgeWebWhaleUiPayload,
  judgeWorktreeIsolation,
} from './live-judges.mjs';
import { buildIsolatedDshEnv, DSH_CLI_BIN, WHALE_UI_HOST } from './temp-env.mjs';

const execFileAsync = promisify(execFile);
const MATH_SUBPROCESS_TIMEOUT_MS = 10_000;

const MATH_HARNESS_SCRIPT = `
import assert from 'node:assert/strict';
const mod = await import(process.argv[1]);
if (typeof mod.add !== 'function') {
  throw new Error('math.js does not export function add');
}
const cases = [[2, 3, 5], [-7, 4, -3], [0, 0, 0], [1000000, 2, 1000002]];
for (const [a, b, expected] of cases) {
  const actual = mod.add(a, b);
  assert.strictEqual(actual, expected, \`add(\${a}, \${b}) returned \${String(actual)}, expected \${expected}\`);
}
`;

const MATH_MUTANTS = [
  { name: 'sub', source: 'export function add(a, b) { return a - b; }\n' },
  { name: 'mul', source: 'export function add(a, b) { return a * b; }\n' },
  { name: 'zero', source: 'export function add() { return 0; }\n' },
];

/**
 * @typedef {{
 *   tempRoot: string,
 *   workspaceRoot: string,
 *   dshHome: string,
 *   proxyUrl: string,
 *   model: string,
 *   timeoutMs: number,
 * }} LiveTaskContext
 */

/**
 * @typedef {import('./report.mjs').EvalTaskResult & {
 *   checks?: import('./live-judges.mjs').JudgeCheck[],
 * }} LiveEvalTaskResult
 */

/**
 * Determine upstream adapter protocol and effective `baseURL` from target model id.
 * @param {string} proxyUrl
 * @param {string} model
 * @returns {{ api: string, baseURL: string }}
 */
function resolveProtocolConfig(proxyUrl, model) {
  if (model === 'ai-apizn-com/gpt-6.2-sol') {
    return { api: 'openai-responses', baseURL: `${proxyUrl}/v1` };
  }
  if (/^devin\/claude-(fable|opus)/u.test(model)) {
    return { api: 'anthropic-messages', baseURL: proxyUrl };
  }
  return { api: 'openai-completions', baseURL: `${proxyUrl}/v1` };
}

/**
 * Write an isolated patch overlay configuring `llm-pi-ai` and `agent-default-model` for Magpie.
 * @param {string} filePath
 * @param {{ proxyUrl: string, model: string, maxTokens?: number }} options
 */
function writeMagpiePatch(filePath, { proxyUrl, model, maxTokens = 4096 }) {
  const { api, baseURL } = resolveProtocolConfig(proxyUrl, model);
  const patch = [
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          magpie: {
            displayName: 'Magpie Eval Proxy',
            apiKeyEnv: 'MAGPIE_API_KEY',
            api,
            baseURL,
            models: [
              {
                id: model,
                name: model,
                contextWindow: 1_048_576,
                maxTokens,
                input: ['text', 'image'],
              },
            ],
          },
        },
      },
    },
    {
      id: 'agent-default-model',
      config: {
        provider: 'magpie',
        model,
      },
    },
  ];
  fs.writeFileSync(filePath, `${JSON.stringify(patch, null, 2)}\n`, 'utf8');
}

/**
 * Run `dsh` asynchronously with timeout and full process-tree termination on timeout.
 * @param {{
 *   args: string[],
 *   cwd: string,
 *   env: NodeJS.ProcessEnv,
 *   timeoutMs: number,
 * }} options
 * @returns {Promise<{ exitCode: number | null, stdout: string, stderr: string, timedOut: boolean }>}
 */
async function runDshAsync({ args, cwd, env, timeoutMs }) {
  const child = spawn(process.execPath, [DSH_CLI_BIN, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...spawnTreeOptions(),
  });
  /** @type {string[]} */
  const outChunks = [];
  /** @type {string[]} */
  const errChunks = [];
  child.stdout?.on('data', chunk => outChunks.push(String(chunk)));
  child.stderr?.on('data', chunk => errChunks.push(String(chunk)));

  let timedOut = false;
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    timedOut = true;
    if (child.pid !== undefined) {
      void killProcessTree(child.pid).catch((err) => {
        // Process may already have terminated right as the timeout callback fired.
        void err;
      });
    }
  }, timeoutMs);

  try {
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', /** @param {number | null} code */ code => resolve(code));
    });
    settled = true;
    return { exitCode, stdout: outChunks.join(''), stderr: errChunks.join(''), timedOut };
  } finally {
    clearTimeout(timer);
    if (!settled && child.pid !== undefined) {
      await killProcessTree(child.pid).catch((err) => {
        // Best-effort process cleanup on unexpected error before exiting task scope.
        void err;
      });
    }
  }
}

/**
 * Create a git repository with an initial commit inside `repoDir`.
 * @param {string} repoDir
 */
async function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Eval Repo\nBASELINE_OK\n', 'utf8');
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Eval Harness'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'eval@example.invalid'], { cwd: repoDir });
  await execFileAsync('git', ['add', 'README.md'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

/**
 * Send one Typert RPC POST call to the running `dsh --profile web` daemon without exposing auth headers.
 * @param {string} origin
 * @param {string} sessionHeader
 * @param {string} method
 * @param {Record<string, unknown>} request
 * @returns {Promise<any>}
 */
async function callWebRpc(origin, sessionHeader, method, request) {
  const response = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      cookie: sessionHeader,
    },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: randomUUID(),
      method,
      payload: { args: { request } },
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`RPC ${method} HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  const envelope = JSON.parse(text);
  if (!envelope?.result?.ok) {
    const errMsg = envelope?.result?.error?.message ?? 'unknown RPC failure';
    throw new Error(`RPC ${method} error: ${errMsg}`);
  }
  return envelope.result.value;
}

/**
 * Return true when `filePath` exists and is a regular file.
 * @param {string} filePath
 * @returns {boolean}
 */
function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (error) {
    void error;
    return false;
  }
}

/**
 * Recursively copy a `math-e2e` workspace tree into an isolated sandbox directory,
 * excluding `.eval-mutants-*`, `.git`, and symlinks.
 * @param {string} srcDir
 * @param {string} destDir
 */
function copyMathWorkspaceTree(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.eval-mutants-') || entry.name === '.git') continue;
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyMathWorkspaceTree(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Run a Node subprocess with timeout, process-tree cleanup, and stripped `NODE_TEST_*` context
 * so nested `node --test` invocations always execute cleanly.
 * @param {readonly string[]} args
 * @param {string} cwd
 * @param {number} timeoutMs
 * @returns {Promise<import('./live-judges.mjs').SubprocessRunObservation>}
 */
async function runNodeSubprocess(args, cwd, timeoutMs) {
  /** @type {NodeJS.ProcessEnv} */
  const childEnv = { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('NODE_TEST_')) delete childEnv[key];
  }
  const child = spawn(process.execPath, [...args], {
    cwd,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...spawnTreeOptions(),
  });
  /** @type {string[]} */
  const outChunks = [];
  /** @type {string[]} */
  const errChunks = [];
  child.stdout?.on('data', chunk => outChunks.push(String(chunk)));
  child.stderr?.on('data', chunk => errChunks.push(String(chunk)));

  let timedOut = false;
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    timedOut = true;
    if (child.pid !== undefined) {
      void killProcessTree(child.pid).catch((err) => {
        // Subprocess may already have terminated right as the timeout fired.
        void err;
      });
    }
  }, timeoutMs);

  try {
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', /** @param {number | null} code */ code => resolve(code));
    });
    settled = true;
    return { exitCode, stdout: outChunks.join(''), stderr: errChunks.join(''), timedOut };
  } finally {
    clearTimeout(timer);
    if (!settled && child.pid !== undefined) {
      await killProcessTree(child.pid).catch((err) => {
        // Best-effort cleanup on unexpected error before leaving scope.
        void err;
      });
    }
  }
}

/**
 * Collect real subprocess observations for `math-e2e`: evaluator-owned harness cases against
 * `math.js`, plus isolated full-workspace-copy TAP runs for baseline `math.js` and the 3 buggy
 * mutants (`sub`, `mul`, `zero`). Never mutates the agent's original workspace files.
 * @param {string} wsDir
 * @returns {Promise<{
 *   hasMathFile: boolean,
 *   hasTestFile: boolean,
 *   harnessRun: import('./live-judges.mjs').SubprocessRunObservation | null,
 *   baselineTestRun: import('./live-judges.mjs').SubprocessRunObservation | null,
 *   mutantRuns: import('./live-judges.mjs').MathMutantRunObservation[],
 * }>}
 */
export async function collectMathE2eObservation(wsDir) {
  const mathPath = path.join(wsDir, 'math.js');
  const testPath = path.join(wsDir, 'math.test.js');
  const hasMathFile = isRegularFile(mathPath);
  const hasTestFile = isRegularFile(testPath);

  /** @type {import('./live-judges.mjs').SubprocessRunObservation | null} */
  const harnessRun = hasMathFile
    ? await runNodeSubprocess(
      ['--input-type=module', '-e', MATH_HARNESS_SCRIPT, pathToFileURL(mathPath).href],
      wsDir,
      MATH_SUBPROCESS_TIMEOUT_MS,
    )
    : null;

  /** @type {import('./live-judges.mjs').SubprocessRunObservation | null} */
  let baselineTestRun = null;
  /** @type {import('./live-judges.mjs').MathMutantRunObservation[]} */
  const mutantRuns = [];

  if (hasTestFile) {
    const tapArgs = ['--test', '--test-isolation=none', '--test-reporter=tap', 'math.test.js'];
    await withOwnedTempDir('eval-math-sandbox-', async (sandboxRoot) => {
      if (hasMathFile) {
        const baselineDir = path.join(sandboxRoot, 'baseline');
        copyMathWorkspaceTree(wsDir, baselineDir);
        baselineTestRun = await runNodeSubprocess(tapArgs, baselineDir, MATH_SUBPROCESS_TIMEOUT_MS);
      }
      for (const mutant of MATH_MUTANTS) {
        const mutantDir = path.join(sandboxRoot, `mutant-${mutant.name}`);
        copyMathWorkspaceTree(wsDir, mutantDir);
        fs.writeFileSync(path.join(mutantDir, 'math.js'), mutant.source, 'utf8');
        const run = await runNodeSubprocess(tapArgs, mutantDir, MATH_SUBPROCESS_TIMEOUT_MS);
        mutantRuns.push({ name: mutant.name, ...run });
      }
    });
  }

  return { hasMathFile, hasTestFile, harnessRun, baselineTestRun, mutantRuns };
}

/**
 * Launch `dsh --profile web`, authenticate a local session, and observe whether the session
 * reaches `idle` along with the wait-loop termination reason.
 * @param {LiveTaskContext} ctx
 * @returns {Promise<import('./live-judges.mjs').WebWhaleUiObservation & { lastWaitReason: string | null, waitIterations: number }>}
 */
async function runWebWhaleUiPayload(ctx) {
  if (!fs.existsSync(WHALE_UI_HOST)) {
    return {
      sessionCreated: false,
      reachedIdle: false,
      waitEndReason: 'missing-whale-ui-host',
      lastWaitReason: null,
      waitIterations: 0,
    };
  }
  const taskWs = path.join(ctx.workspaceRoot, 'web-whaleui-payload');
  const taskHome = path.join(ctx.dshHome, 'web-whaleui-payload');
  fs.mkdirSync(taskWs, { recursive: true });
  fs.mkdirSync(taskHome, { recursive: true });
  const patchFile = path.join(taskHome, 'patch.yml');
  writeMagpiePatch(patchFile, { proxyUrl: ctx.proxyUrl, model: ctx.model });

  const env = buildIsolatedDshEnv({
    dshHome: taskHome,
    extraEnv: { DSHD_WHALE_UI_ENABLED: '1', DSHD_WHALE_UI_HOST: WHALE_UI_HOST },
  });
  const child = spawn(
    process.execPath,
    [DSH_CLI_BIN, '--profile', 'web', '--skip-user-plugins', '--patch', patchFile, '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { cwd: taskWs, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...spawnTreeOptions() },
  );

  try {
    const launchUrl = await new Promise((resolve, reject) => {
      let stdoutAcc = '';
      let stderrAcc = '';
      const deadline = setTimeout(() => {
        reject(new Error(`Timed out waiting for dsh web URL (${stderrAcc.slice(-300)})`));
      }, Math.min(ctx.timeoutMs, 45_000));
      const cleanup = () => {
        clearTimeout(deadline);
        child.off('error', onError);
        child.off('close', onClose);
      };
      const onError = (/** @type {unknown} */ err) => {
        cleanup();
        reject(err);
      };
      const onClose = (/** @type {number | null} */ code) => {
        cleanup();
        reject(new Error(`dsh web exited early with code ${String(code)}: ${stderrAcc.slice(-300)}`));
      };
      child.on('error', onError);
      child.on('close', onClose);
      child.stdout?.on('data', (chunk) => {
        stdoutAcc += String(chunk);
        const match = stdoutAcc.match(/^dsh web:\s*(https?:\/\/\S+)/mu);
        if (match?.[1]) {
          cleanup();
          resolve(match[1]);
        }
      });
      child.stderr?.on('data', (chunk) => {
        stderrAcc += String(chunk);
      });
    });

    const authRes = await fetch(launchUrl, { redirect: 'manual' });
    const rawCookie = authRes.headers.getSetCookie()[0];
    if (!rawCookie) {
      throw new Error(`dsh web auth did not issue session header (HTTP ${authRes.status})`);
    }
    const cookiePair = rawCookie.split(';', 1)[0] ?? '';
    const origin = new URL(launchUrl).origin;

    const created = await callWebRpc(origin, cookiePair, 'session/create', { cwd: taskWs });
    const sessionId = String(created.sessionId);
    await callWebRpc(origin, cookiePair, 'session/prompt', {
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'Reply immediately with WEB_WHALEUI_OK without using tools.' }],
    });

    let reachedIdle = false;
    let waitEndReason = 'deadline-exceeded';
    /** @type {string | null} */
    let lastWaitReason = null;
    let waitIterations = 0;
    const deadlineAt = Date.now() + ctx.timeoutMs;
    while (Date.now() < deadlineAt) {
      waitIterations += 1;
      const waitRes = await callWebRpc(origin, cookiePair, 'session/wait', {
        sessionId,
        timeoutMs: Math.max(5_000, Math.min(30_000, deadlineAt - Date.now())),
      });
      const reason = typeof waitRes?.reason === 'string' ? waitRes.reason : 'unknown';
      lastWaitReason = reason;
      if (reason === 'idle') {
        reachedIdle = true;
        waitEndReason = 'idle';
        break;
      }
      if (reason === 'input-required') {
        waitEndReason = 'input-required';
        break;
      }
    }
    return {
      sessionCreated: Boolean(sessionId),
      reachedIdle,
      waitEndReason,
      lastWaitReason,
      waitIterations,
    };
  } finally {
    if (child.pid !== undefined) {
      await killProcessTree(child.pid).catch((err) => {
        // Web daemon might already have terminated cleanly.
        void err;
      });
    }
  }
}

/**
 * Execute `glob` in a bare non-Git directory containing `.gitignore` and return raw CLI observations.
 * @param {LiveTaskContext} ctx
 * @returns {Promise<import('./live-judges.mjs').GlobBareObservation>}
 */
async function runGlobBareLive(ctx) {
  const wsDir = path.join(ctx.workspaceRoot, 'glob-bare');
  const homeDir = path.join(ctx.dshHome, 'glob-bare');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'dist'), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.gitignore'), 'node_modules/\ndist/\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'src', 'keep.txt'), 'KEEP_MARKER_99\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'node_modules', 'pkg', 'bad.txt'), 'BAD_DEP\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'dist', 'out.txt'), 'BAD_DIST\n', 'utf8');

  const patchFile = path.join(homeDir, 'patch.yml');
  writeMagpiePatch(patchFile, { proxyUrl: ctx.proxyUrl, model: ctx.model });
  const env = buildIsolatedDshEnv({ dshHome: homeDir });
  return runDshAsync({
    args: [
      '--profile', 'headless', '--skip-user-plugins', '--patch', patchFile,
      '--permission-mode', 'danger-full-access', '--approval-policy', 'never',
      'Use the glob tool with pattern "**/*" in this directory. Output ONLY the relative file paths found by glob, one per line.',
    ],
    cwd: wsDir,
    env,
    timeoutMs: ctx.timeoutMs,
  });
}

/**
 * Execute `math-e2e` task and collect raw CLI output plus isolated harness/baseline/mutant runs.
 * @param {LiveTaskContext} ctx
 * @returns {Promise<import('./live-judges.mjs').MathE2eObservation>}
 */
async function runMathE2eLive(ctx) {
  const wsDir = path.join(ctx.workspaceRoot, 'math-e2e');
  const homeDir = path.join(ctx.dshHome, 'math-e2e');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const patchFile = path.join(homeDir, 'patch.yml');
  writeMagpiePatch(patchFile, { proxyUrl: ctx.proxyUrl, model: ctx.model });
  const env = buildIsolatedDshEnv({ dshHome: homeDir });
  const prompt = 'Create ESM file math.js exporting add(a, b) that returns a + b, and math.test.js using node:test and node:assert/strict to test add(2, 3) === 5. Run `node --test math.test.js` and finish with exact token TEST_PASS.';
  const res = await runDshAsync({
    args: [
      '--profile', 'headless', '--skip-user-plugins', '--patch', patchFile,
      '--permission-mode', 'danger-full-access', '--approval-policy', 'never',
      prompt,
    ],
    cwd: wsDir,
    env,
    timeoutMs: ctx.timeoutMs,
  });
  const fsObs = await collectMathE2eObservation(wsDir);
  return { ...res, ...fsObs };
}

/**
 * Execute `max-tokens-continuation` with `maxTokens: 55` and collect raw CLI output.
 * @param {LiveTaskContext} ctx
 * @returns {Promise<import('./live-judges.mjs').MaxTokensContinuationObservation>}
 */
async function runMaxTokensContinuationLive(ctx) {
  const wsDir = path.join(ctx.workspaceRoot, 'max-tokens-continuation');
  const homeDir = path.join(ctx.dshHome, 'max-tokens-continuation');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const patchFile = path.join(homeDir, 'patch.yml');
  writeMagpiePatch(patchFile, { proxyUrl: ctx.proxyUrl, model: ctx.model, maxTokens: 55 });
  const env = buildIsolatedDshEnv({ dshHome: homeDir });
  return runDshAsync({
    args: [
      '--profile', 'headless', '--skip-user-plugins', '--patch', patchFile,
      '--permission-mode', 'danger-full-access', '--approval-policy', 'never',
      'Write the integers from 1 to 35 separated by spaces, ending with the exact marker DONE_35.',
    ],
    cwd: wsDir,
    env,
    timeoutMs: ctx.timeoutMs,
  });
}

/**
 * Execute `worktree-isolation` and collect raw CLI output, git worktree/branch counts, and README snapshot.
 * @param {LiveTaskContext} ctx
 * @returns {Promise<import('./live-judges.mjs').WorktreeIsolationObservation>}
 */
async function runWorktreeIsolationLive(ctx) {
  const wsDir = path.join(ctx.workspaceRoot, 'worktree-isolation');
  const homeDir = path.join(ctx.dshHome, 'worktree-isolation');
  fs.mkdirSync(homeDir, { recursive: true });
  await initGitRepo(wsDir);
  const readmePath = path.join(wsDir, 'README.md');
  const readmeBefore = fs.readFileSync(readmePath, 'utf8');

  const patchFile = path.join(homeDir, 'patch.yml');
  writeMagpiePatch(patchFile, { proxyUrl: ctx.proxyUrl, model: ctx.model });
  const env = buildIsolatedDshEnv({ dshHome: homeDir });
  const res = await runDshAsync({
    args: [
      '--profile', 'headless', '--skip-user-plugins', '--patch', patchFile,
      '--permission-mode', 'danger-full-access', '--approval-policy', 'never',
      'Delegate a read-only subagent using isolation "worktree" to read README.md without editing any file and return WORKTREE_OK. After it finishes, reply with WORKTREE_ISOLATION_PASS.',
    ],
    cwd: wsDir,
    env,
    timeoutMs: ctx.timeoutMs,
  });

  const { stdout: wtOut } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: wsDir, encoding: 'utf8' });
  const worktreeCount = wtOut.split(/\r?\n/u).filter(line => line.startsWith('worktree ')).length;
  const { stdout: branchOut } = await execFileAsync('git', ['branch', '--list'], { cwd: wsDir, encoding: 'utf8' });
  const branchCount = branchOut.split(/\r?\n/u).filter(line => line.trim().length > 0).length;
  const readmeAfter = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : null;
  return {
    ...res,
    worktreeCount,
    branchCount,
    readmeBefore,
    readmeAfter,
  };
}

/**
 * Dispatch one live task to its observation collector and pure synchronous judge.
 * @param {string} name
 * @param {LiveTaskContext} ctx
 * @param {() => import('./proxy.mjs').MeteringMetrics} snapshotMetrics
 * @returns {Promise<{
 *   verdict: import('./live-judges.mjs').JudgeVerdict,
 *   metrics: import('./proxy.mjs').MeteringMetrics,
 *   details: Record<string, unknown>,
 * } | null>}
 */
async function executeAndJudgeTask(name, ctx, snapshotMetrics) {
  if (name === 'web-whaleui-payload') {
    const obs = await runWebWhaleUiPayload(ctx);
    const metrics = snapshotMetrics();
    return {
      verdict: judgeWebWhaleUiPayload(obs, metrics),
      metrics,
      details: {
        sessionCreated: obs.sessionCreated,
        reachedIdle: obs.reachedIdle,
        waitEndReason: obs.waitEndReason,
        lastWaitReason: obs.lastWaitReason,
        waitIterations: obs.waitIterations,
        step1SystemRole: metrics.step1SystemRole,
        step1ToolCount: metrics.step1ToolCount,
      },
    };
  }
  if (name === 'glob-bare') {
    const obs = await runGlobBareLive(ctx);
    const metrics = snapshotMetrics();
    return {
      verdict: judgeGlobBare(obs),
      metrics,
      details: { exitCode: obs.exitCode, timedOut: obs.timedOut },
    };
  }
  if (name === 'math-e2e') {
    const obs = await runMathE2eLive(ctx);
    const metrics = snapshotMetrics();
    return {
      verdict: judgeMathE2e(obs),
      metrics,
      details: { exitCode: obs.exitCode, timedOut: obs.timedOut },
    };
  }
  if (name === 'max-tokens-continuation') {
    const obs = await runMaxTokensContinuationLive(ctx);
    const metrics = snapshotMetrics();
    return {
      verdict: judgeMaxTokensContinuation(obs, metrics),
      metrics,
      details: {
        exitCode: obs.exitCode,
        timedOut: obs.timedOut,
        finishReasons: metrics.finishReasons,
        mainHttpRequests: metrics.mainHttpRequests,
      },
    };
  }
  if (name === 'worktree-isolation') {
    const obs = await runWorktreeIsolationLive(ctx);
    const metrics = snapshotMetrics();
    return {
      verdict: judgeWorktreeIsolation(obs, metrics),
      metrics,
      details: {
        exitCode: obs.exitCode,
        timedOut: obs.timedOut,
        worktreeCount: obs.worktreeCount,
        branchCount: obs.branchCount,
        toolCallCount: metrics.toolCalls.length,
      },
    };
  }
  return null;
}

/**
 * Execute the requested live tasks sequentially through the loopback metering proxy.
 * @param {{
 *   tasks: readonly string[],
 *   tempRoot: string,
 *   workspaceRoot: string,
 *   dshHome: string,
 *   proxy: Awaited<ReturnType<import('./proxy.mjs').startMeteringProxy>>,
 *   model: string,
 *   timeoutMs: number,
 * }} options
 * @returns {Promise<LiveEvalTaskResult[]>}
 */
export async function runLiveSuite(options) {
  if (!fs.existsSync(DSH_CLI_BIN)) {
    throw new Error(`Compiled CLI entrypoint not found at "${DSH_CLI_BIN}". Run "npm run setup:harness" first.`);
  }

  /** @type {LiveEvalTaskResult[]} */
  const results = [];
  for (const name of options.tasks) {
    options.proxy.resetMetrics();
    const started = performance.now();
    try {
      const outcome = await executeAndJudgeTask(
        name,
        {
          tempRoot: options.tempRoot,
          workspaceRoot: options.workspaceRoot,
          dshHome: options.dshHome,
          proxyUrl: options.proxy.url,
          model: options.model,
          timeoutMs: options.timeoutMs,
        },
        () => options.proxy.snapshotMetrics(),
      );
      if (!outcome) {
        const message = `Unknown live task "${name}"`;
        results.push({
          name,
          pass: false,
          durationMs: 0,
          checks: [{ name: 'task-lookup', ok: false, detail: message }],
          error: message,
        });
        continue;
      }
      const { verdict, metrics, details } = outcome;
      results.push({
        name,
        pass: verdict.pass,
        durationMs: Math.round(performance.now() - started),
        metrics,
        checks: verdict.checks,
        details,
        ...(!verdict.pass ? { error: formatFailedChecks(verdict.checks) } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({
        name,
        pass: false,
        durationMs: Math.round(performance.now() - started),
        metrics: options.proxy.snapshotMetrics(),
        checks: [{ name: 'task-execution', ok: false, detail: message }],
        error: message,
      });
    }
  }
  return results;
}
