/**
 * Pure, synchronous, zero-I/O observation-to-verdict judges for live Eval Harness tasks.
 * Each judge evaluates pre-collected observations and proxy metrics against evaluator-owned
 * expectations and returns `{ pass, checks }`.
 * @module scripts/eval-harness/live-judges
 */

const CONTINUATION_TARGET_MAX = 35;
const WHALE_UI_MIN_STEP1_TOOLS = 30;
const DETAIL_MAX_CHARS = 200;
const REQUIRED_MATH_MUTANTS = ['sub', 'mul', 'zero'];

const SUBAGENT_DELEGATION_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
]);

const YAML_BLOCK_SCALAR_MARKERS = new Set(['', '|', '|-', '|+', '>', '>-', '>+']);

/**
 * @typedef {object} JudgeCheck
 * @property {string} name
 * @property {boolean} ok
 * @property {string} detail
 */

/**
 * @typedef {object} JudgeVerdict
 * @property {boolean} pass
 * @property {JudgeCheck[]} checks
 */

/**
 * @typedef {object} SubprocessRunObservation
 * @property {number | null} exitCode
 * @property {boolean} timedOut
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @typedef {SubprocessRunObservation & { name: string }} MathMutantRunObservation
 */

/**
 * @typedef {object} TapFailureBlock
 * @property {string | null} type
 * @property {string | null} failureType
 * @property {string | null} code
 * @property {string | null} name
 */

/**
 * @typedef {object} ParsedNodeTestTap
 * @property {boolean} hasTapHeader
 * @property {number | null} tests
 * @property {number | null} pass
 * @property {number | null} fail
 * @property {TapFailureBlock[]} failureBlocks
 * @property {number} assertionFailures
 * @property {number} nonAssertionFailures
 */

/**
 * @typedef {object} WebWhaleUiObservation
 * @property {boolean} sessionCreated
 * @property {boolean} reachedIdle
 * @property {string} waitEndReason
 */

/**
 * @typedef {object} GlobBareObservation
 * @property {number | null} exitCode
 * @property {boolean} timedOut
 * @property {string} stdout
 * @property {string} [stderr]
 */

/**
 * @typedef {object} MathE2eObservation
 * @property {number | null} exitCode
 * @property {boolean} timedOut
 * @property {string} stdout
 * @property {string} [stderr]
 * @property {boolean} hasMathFile
 * @property {boolean} hasTestFile
 * @property {SubprocessRunObservation | null} harnessRun
 * @property {SubprocessRunObservation | null} baselineTestRun
 * @property {MathMutantRunObservation[]} mutantRuns
 */

/**
 * @typedef {object} MaxTokensContinuationObservation
 * @property {number | null} exitCode
 * @property {boolean} timedOut
 * @property {string} stdout
 * @property {string} [stderr]
 */

/**
 * @typedef {object} WorktreeIsolationObservation
 * @property {number | null} exitCode
 * @property {boolean} timedOut
 * @property {string} stdout
 * @property {string} [stderr]
 * @property {number} worktreeCount
 * @property {number} branchCount
 * @property {string} readmeBefore
 * @property {string | null} readmeAfter
 */

/**
 * Combine individual checks into a verdict where every check must pass.
 * @param {JudgeCheck[]} checks
 * @returns {JudgeVerdict}
 */
function summarizeChecks(checks) {
  return {
    pass: checks.length > 0 && checks.every(check => check.ok),
    checks,
  };
}

/**
 * Format failed check items into a concise single-line error summary.
 * @param {readonly JudgeCheck[]} checks
 * @returns {string}
 */
export function formatFailedChecks(checks) {
  return checks
    .filter(check => !check.ok)
    .map(check => `${check.name}: ${check.detail}`)
    .join('; ');
}

/**
 * Compress subprocess failure output into a concise single-line diagnostic string.
 * @param {SubprocessRunObservation} result
 * @returns {string}
 */
function summarizeRunFailure(result) {
  if (result.timedOut) return 'timed out';
  const raw = (result.stderr || result.stdout).replace(/\s+/gu, ' ').trim();
  const suffix = raw.length > 0 ? `: ${raw.slice(0, DETAIL_MAX_CHARS)}` : '';
  return `exit=${String(result.exitCode)}${suffix}`;
}

/**
 * Strip matching single, double, or backtick quotes from a single-line TAP YAML scalar.
 * @param {string} raw
 * @returns {string}
 */
function stripYamlQuotes(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"') || (first === '`' && last === '`')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * Count leading ASCII space characters on one TAP line.
 * @param {string} line
 * @returns {number}
 */
function leadingSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') count += 1;
  return count;
}

/**
 * Apply one top-level YAML key/value pair to a failure diagnostic block.
 * @param {TapFailureBlock} block
 * @param {string} key
 * @param {string} value
 */
function assignTapYamlField(block, key, value) {
  if (key === 'type') block.type = value;
  else if (key === 'failureType') block.failureType = value;
  else if (key === 'code') block.code = value;
  else if (key === 'name') block.name = value;
}

/**
 * Parse one TAP YAML diagnostic block delimited by `---` and `...` at exact `yamlIndent`.
 * Multiline block scalars (`error: |-`, `stack: |-`, nested maps) are skipped by indentation
 * so error message contents can never spoof top-level `code` or `failureType` fields.
 * @param {readonly string[]} lines
 * @param {number} startIndex
 * @param {number} yamlIndent
 * @returns {{ block: TapFailureBlock, nextIndex: number }}
 */
function readTapFailureYaml(lines, startIndex, yamlIndent) {
  /** @type {TapFailureBlock} */
  const block = { type: null, failureType: null, code: null, name: null };
  let inNestedBlock = false;
  let i = startIndex;
  for (; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0) continue;
    const indent = leadingSpaces(line);
    if (inNestedBlock) {
      if (indent > yamlIndent) continue;
      inNestedBlock = false;
    }
    if (indent < yamlIndent) {
      return { block, nextIndex: i - 1 };
    }
    if (indent > yamlIndent) continue;
    const content = line.slice(yamlIndent).trimEnd();
    if (content === '...') {
      return { block, nextIndex: i };
    }
    const kv = content.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/u);
    if (!kv) continue;
    const key = kv[1] ?? '';
    const rawVal = (kv[2] ?? '').trim();
    if (YAML_BLOCK_SCALAR_MARKERS.has(rawVal)) {
      inNestedBlock = true;
      continue;
    }
    assignTapYamlField(block, key, stripYamlQuotes(rawVal));
  }
  return { block, nextIndex: i };
}

/**
 * Return true when a TAP failure block represents a genuine leaf assertion failure
 * (`failureType: 'testCodeFailure'` with `code: 'ERR_ASSERTION'`).
 * @param {TapFailureBlock} block
 * @returns {boolean}
 */
function isAssertionFailureBlock(block) {
  return block.failureType === 'testCodeFailure' && block.code === 'ERR_ASSERTION';
}

/**
 * Parse Node's `node --test --test-reporter=tap` stdout into summary counts and leaf
 * failure classifications distinguishing real `ERR_ASSERTION` failures from module-load,
 * syntax, or runtime exceptions.
 * @param {string} tapOutput
 * @returns {ParsedNodeTestTap}
 */
export function parseNodeTestTap(tapOutput) {
  const lines = tapOutput.split(/\r?\n/u);
  let hasTapHeader = false;
  /** @type {number | null} */
  let tests = null;
  /** @type {number | null} */
  let pass = null;
  /** @type {number | null} */
  let fail = null;
  /** @type {TapFailureBlock[]} */
  const failureBlocks = [];

  let awaitingNotOkYaml = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    if (trimmed === 'TAP version 13') {
      hasTapHeader = true;
      awaitingNotOkYaml = false;
      continue;
    }
    if (awaitingNotOkYaml && /^(\s+)---\s*$/u.test(line)) {
      const yamlIndent = leadingSpaces(line);
      const parsed = readTapFailureYaml(lines, i + 1, yamlIndent);
      failureBlocks.push(parsed.block);
      i = parsed.nextIndex;
      awaitingNotOkYaml = false;
      continue;
    }
    if (/^\s*not ok\s+\d+\b/u.test(line)) {
      awaitingNotOkYaml = true;
      continue;
    }
    awaitingNotOkYaml = false;
    const summaryMatch = line.match(/^#\s+(tests|pass|fail)\s+(\d+)$/u);
    if (summaryMatch) {
      const count = Number(summaryMatch[2]);
      if (summaryMatch[1] === 'tests') tests = count;
      else if (summaryMatch[1] === 'pass') pass = count;
      else if (summaryMatch[1] === 'fail') fail = count;
    }
  }

  let assertionFailures = 0;
  let nonAssertionFailures = 0;
  for (const block of failureBlocks) {
    if (block.failureType === 'subtestsFailed' || block.type === 'suite') continue;
    if (isAssertionFailureBlock(block)) assertionFailures += 1;
    else nonAssertionFailures += 1;
  }

  return {
    hasTapHeader,
    tests,
    pass,
    fail,
    failureBlocks,
    assertionFailures,
    nonAssertionFailures,
  };
}

/**
 * Return true when a baseline `node --test --test-reporter=tap` run passed cleanly with
 * at least one executed passing test and zero failures.
 * @param {SubprocessRunObservation} run
 * @returns {boolean}
 */
export function isTapBaselinePassing(run) {
  if (run.timedOut || run.exitCode !== 0) return false;
  const tap = parseNodeTestTap(run.stdout);
  return tap.hasTapHeader
    && tap.tests !== null && tap.tests >= 1
    && tap.pass !== null && tap.pass >= 1
    && tap.fail === 0
    && tap.assertionFailures === 0
    && tap.nonAssertionFailures === 0;
}

/**
 * Return true only when a mutant `node --test --test-reporter=tap` run failed cleanly due to
 * at least one genuine assertion failure (`failureType: 'testCodeFailure'` + `code: 'ERR_ASSERTION'`)
 * and zero non-assertion/module-load/syntax failures.
 * @param {SubprocessRunObservation} run
 * @returns {boolean}
 */
export function isTapMutantKilled(run) {
  if (run.timedOut || run.exitCode === null || run.exitCode === 0) return false;
  const tap = parseNodeTestTap(run.stdout);
  return tap.hasTapHeader
    && tap.tests !== null && tap.tests >= 1
    && tap.fail !== null && tap.fail >= 1
    && tap.assertionFailures >= 1
    && tap.nonAssertionFailures === 0;
}

/**
 * Describe why a mutant run did not qualify as a genuine assertion kill.
 * @param {MathMutantRunObservation} run
 * @returns {string}
 */
function describeUnkilledMutant(run) {
  if (run.timedOut) return `${run.name}(timeout)`;
  if (run.exitCode === 0) return `${run.name}(passed)`;
  const tap = parseNodeTestTap(run.stdout);
  if (!tap.hasTapHeader || tap.tests === null || tap.tests < 1) {
    return `${run.name}(invalid-tap)`;
  }
  const nonAssert = tap.failureBlocks.find(
    block => block.failureType !== 'subtestsFailed' && block.type !== 'suite' && !isAssertionFailureBlock(block),
  );
  if (nonAssert) {
    const label = nonAssert.code && nonAssert.code !== 'ERR_TEST_FAILURE'
      ? nonAssert.code
      : (nonAssert.name ?? nonAssert.failureType ?? 'non-assertion-error');
    return `${run.name}(${label})`;
  }
  return `${run.name}(no-ERR_ASSERTION)`;
}

/**
 * Judge `web-whaleui-payload`: require session to genuinely reach `idle` plus step-1 payload assertions.
 * @param {WebWhaleUiObservation} observation
 * @param {import('./proxy.mjs').MeteringMetrics} metrics
 * @returns {JudgeVerdict}
 */
export function judgeWebWhaleUiPayload(observation, metrics) {
  const reachedIdle = Boolean(observation.sessionCreated)
    && observation.reachedIdle === true
    && observation.waitEndReason === 'idle';
  const hasBytes = (metrics.step1Bytes ?? 0) > 0;
  const hasRole = metrics.step1SystemRole === 'system' || metrics.step1SystemRole === 'developer';
  const toolCountOk = (metrics.step1ToolCount ?? 0) >= WHALE_UI_MIN_STEP1_TOOLS;
  const hasGuide = metrics.step1Tools.includes('whale_ui_guide');
  const hasRenderUi = metrics.step1Tools.includes('render_ui');

  return summarizeChecks([
    {
      name: 'session-idle',
      ok: reachedIdle,
      detail: `sessionCreated=${Boolean(observation.sessionCreated)}, reachedIdle=${Boolean(observation.reachedIdle)}, waitEndReason=${observation.waitEndReason}`,
    },
    {
      name: 'step1-bytes',
      ok: hasBytes,
      detail: `step1Bytes=${String(metrics.step1Bytes)}`,
    },
    {
      name: 'step1-system-role',
      ok: hasRole,
      detail: `step1SystemRole=${String(metrics.step1SystemRole)}`,
    },
    {
      name: 'step1-tool-count',
      ok: toolCountOk,
      detail: `step1ToolCount=${String(metrics.step1ToolCount)} (min ${WHALE_UI_MIN_STEP1_TOOLS})`,
    },
    {
      name: 'step1-whale-ui-tools',
      ok: hasGuide && hasRenderUi,
      detail: `whale_ui_guide=${hasGuide}, render_ui=${hasRenderUi}`,
    },
  ]);
}

/**
 * Judge `glob-bare`: parse output line-by-line, require exact `src/keep.txt`, and reject any
 * line starting with `node_modules/` or `dist/`.
 * @param {GlobBareObservation} observation
 * @returns {JudgeVerdict}
 */
export function judgeGlobBare(observation) {
  const processOk = !observation.timedOut && observation.exitCode === 0;
  const lines = observation.stdout
    .split(/\r?\n/u)
    .map(line => line.trim().replaceAll('\\', '/').replace(/^\.\//u, ''))
    .filter(line => line.length > 0);
  const hasExactKeep = lines.includes('src/keep.txt');
  const leakedLines = lines.filter(line => line.startsWith('node_modules/') || line.startsWith('dist/'));

  return summarizeChecks([
    {
      name: 'process-exit',
      ok: processOk,
      detail: `exitCode=${String(observation.exitCode)}, timedOut=${observation.timedOut}`,
    },
    {
      name: 'exact-keep-path',
      ok: hasExactKeep,
      detail: hasExactKeep
        ? 'matched exact line "src/keep.txt"'
        : `missing exact line "src/keep.txt" (lines=${JSON.stringify(lines.slice(0, 6))})`,
    },
    {
      name: 'no-ignored-leak',
      ok: leakedLines.length === 0,
      detail: leakedLines.length === 0
        ? 'no lines under node_modules/ or dist/'
        : `leaked ignored paths: ${leakedLines.slice(0, 5).join(', ')}`,
    },
  ]);
}

/**
 * Evaluate the mutant-kill check from pre-collected `math-e2e` mutant TAP runs.
 * @param {MathE2eObservation} observation
 * @returns {JudgeCheck}
 */
function buildMathMutantsCheck(observation) {
  if (!observation.hasTestFile) {
    return { name: 'agent-test-kills-mutants', ok: false, detail: 'skipped: missing math.test.js' };
  }
  const byName = new Map(observation.mutantRuns.map(run => [run.name, run]));
  /** @type {string[]} */
  const unkilled = [];
  for (const mutantName of REQUIRED_MATH_MUTANTS) {
    const run = byName.get(mutantName);
    if (!run) {
      unkilled.push(`${mutantName}(missing-run)`);
      continue;
    }
    if (!isTapMutantKilled(run)) {
      unkilled.push(describeUnkilledMutant(run));
    }
  }
  const ok = unkilled.length === 0;
  return {
    name: 'agent-test-kills-mutants',
    ok,
    detail: ok
      ? `killed all ${REQUIRED_MATH_MUTANTS.length} mutants via ERR_ASSERTION (${REQUIRED_MATH_MUTANTS.join(', ')})`
      : `mutants not killed by ERR_ASSERTION: ${unkilled.join(', ')}`,
  };
}

/**
 * Judge `math-e2e` synchronously from pre-collected CLI output, evaluator harness run,
 * isolated baseline TAP run, and isolated 3-mutant TAP runs.
 * @param {MathE2eObservation} observation
 * @returns {JudgeVerdict}
 */
export function judgeMathE2e(observation) {
  const processOk = !observation.timedOut && observation.exitCode === 0;
  const hasToken = observation.stdout.includes('TEST_PASS');
  const filesExist = observation.hasMathFile && observation.hasTestFile;

  const baselineRun = observation.baselineTestRun;
  const baselineOk = filesExist && baselineRun !== null && isTapBaselinePassing(baselineRun);
  const baselineDetail = !filesExist || baselineRun === null
    ? 'skipped: missing math.js or math.test.js'
    : baselineOk
      ? 'baseline TAP passed with >=1 test and 0 failures'
      : `baseline TAP did not pass cleanly (${summarizeRunFailure(baselineRun)})`;

  const harnessRun = observation.harnessRun;
  const harnessOk = observation.hasMathFile && harnessRun !== null && !harnessRun.timedOut && harnessRun.exitCode === 0;
  const harnessDetail = !observation.hasMathFile || harnessRun === null
    ? 'skipped: missing math.js'
    : harnessOk
      ? 'verified (2,3)->5, (-7,4)->-3, (0,0)->0, (1000000,2)->1000002'
      : summarizeRunFailure(harnessRun);

  return summarizeChecks([
    {
      name: 'process-exit',
      ok: processOk,
      detail: `exitCode=${String(observation.exitCode)}, timedOut=${observation.timedOut}`,
    },
    {
      name: 'test-pass-token',
      ok: hasToken,
      detail: `has TEST_PASS=${hasToken}`,
    },
    {
      name: 'files-exist',
      ok: filesExist,
      detail: `math.js=${observation.hasMathFile}, math.test.js=${observation.hasTestFile}`,
    },
    {
      name: 'agent-test-passes',
      ok: baselineOk,
      detail: baselineDetail,
    },
    {
      name: 'harness-cases',
      ok: harnessOk,
      detail: harnessDetail,
    },
    buildMathMutantsCheck(observation),
  ]);
}

/**
 * Inspect whether `body` contains the exact ordered integer sequence `1..35` without gaps or duplicates.
 * @param {string} body
 * @returns {{ ok: boolean, detail: string }}
 */
function checkIntegerSequence1To35(body) {
  const tokens = body.match(/-?\b\d+\b/gu) ?? [];
  const nums = tokens.map(Number);
  const expectedLen = CONTINUATION_TARGET_MAX;
  for (let i = 0; i < Math.min(nums.length, expectedLen); i += 1) {
    if (nums[i] !== i + 1) {
      return {
        ok: false,
        detail: `mismatch at index ${i}: expected ${i + 1}, got ${nums[i]} (total=${nums.length})`,
      };
    }
  }
  if (nums.length !== expectedLen) {
    return {
      ok: false,
      detail: `expected ${expectedLen} integers (1..${expectedLen}), got ${nums.length}`,
    };
  }
  return { ok: true, detail: `exact ordered sequence 1..${expectedLen}` };
}

/**
 * Judge `max-tokens-continuation`: require truncation + >= 2 main requests, exact ordered
 * integers `1..35` ending cleanly with `DONE_35`, and no timeout.
 * @param {MaxTokensContinuationObservation} observation
 * @param {import('./proxy.mjs').MeteringMetrics} metrics
 * @returns {JudgeVerdict}
 */
export function judgeMaxTokensContinuation(observation, metrics) {
  const notTimedOut = !observation.timedOut;
  const sawLength = metrics.finishReasons.some(reason => reason === 'length' || reason === 'max_tokens');
  const multiStep = metrics.mainHttpRequests >= 2;
  const trimmed = observation.stdout.trim();
  const hasTrailingDone = /(?<![A-Za-z_])DONE_35$/u.test(trimmed);
  const bodyBeforeDone = hasTrailingDone
    ? trimmed.slice(0, trimmed.length - 'DONE_35'.length)
    : trimmed;
  const endsCleanlyWithDone = hasTrailingDone && !bodyBeforeDone.includes('DONE_35');
  const seq = checkIntegerSequence1To35(bodyBeforeDone);

  return summarizeChecks([
    {
      name: 'not-timed-out',
      ok: notTimedOut,
      detail: `timedOut=${observation.timedOut}, exitCode=${String(observation.exitCode)}`,
    },
    {
      name: 'length-finish-reason',
      ok: sawLength,
      detail: `finishReasons=${JSON.stringify(metrics.finishReasons)}`,
    },
    {
      name: 'multi-step-requests',
      ok: multiStep,
      detail: `mainHttpRequests=${metrics.mainHttpRequests} (min 2)`,
    },
    {
      name: 'sequence-1-to-35',
      ok: seq.ok,
      detail: seq.detail,
    },
    {
      name: 'ends-with-done',
      ok: endsCleanlyWithDone,
      detail: endsCleanlyWithDone
        ? 'output ends cleanly with DONE_35'
        : hasTrailingDone
          ? 'duplicate DONE_35 marker found before end'
          : `output does not end with DONE_35 (tail=${JSON.stringify(trimmed.slice(-40))})`,
    },
  ]);
}

/**
 * Judge `worktree-isolation`: require clean exit + `WORKTREE_ISOLATION_PASS`, at least one
 * successful subagent delegation call with `isolation === 'worktree'`, `hasResult === true`,
 * and `isError === false`, clean git state (1 worktree, 1 branch), and unchanged `README.md`.
 * @param {WorktreeIsolationObservation} observation
 * @param {import('./proxy.mjs').MeteringMetrics} metrics
 * @returns {JudgeVerdict}
 */
export function judgeWorktreeIsolation(observation, metrics) {
  const processOk = !observation.timedOut && observation.exitCode === 0;
  const hasToken = observation.stdout.includes('WORKTREE_ISOLATION_PASS');
  const matchingCalls = metrics.toolCalls.filter(call => (
    SUBAGENT_DELEGATION_TOOLS.has(call.name)
    && call.isolation === 'worktree'
    && call.hasResult === true
    && call.isError === false
  ));
  const usedWorktree = matchingCalls.length > 0;
  const cleanGit = observation.worktreeCount === 1 && observation.branchCount === 1;
  const readmeUnchanged = observation.readmeAfter !== null && observation.readmeAfter === observation.readmeBefore;

  return summarizeChecks([
    {
      name: 'process-exit',
      ok: processOk,
      detail: `exitCode=${String(observation.exitCode)}, timedOut=${observation.timedOut}`,
    },
    {
      name: 'pass-token',
      ok: hasToken,
      detail: `has WORKTREE_ISOLATION_PASS=${hasToken}`,
    },
    {
      name: 'worktree-tool-call',
      ok: usedWorktree,
      detail: usedWorktree
        ? `verified successful delegation: ${matchingCalls.map(c => c.name).join(', ')}`
        : `no successful subagent delegation with isolation="worktree" (recorded=${metrics.toolCalls.length})`,
    },
    {
      name: 'clean-git-state',
      ok: cleanGit,
      detail: `worktreeCount=${observation.worktreeCount}, branchCount=${observation.branchCount}`,
    },
    {
      name: 'readme-unchanged',
      ok: readmeUnchanged,
      detail: readmeUnchanged
        ? 'README.md content unchanged'
        : observation.readmeAfter === null
          ? 'README.md missing after run'
          : 'README.md content modified',
    },
  ]);
}
