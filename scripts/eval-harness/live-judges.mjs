/**
 * Pure, synchronous, zero-I/O observation-to-verdict judges for live Eval Harness tasks.
 * Each judge evaluates pre-collected observations and proxy metrics against evaluator-owned
 * expectations and returns `{ pass, checks }` containing only structured metadata (never raw
 * subprocess stdout/stderr excerpts).
 * @module scripts/eval-harness/live-judges
 */

const CONTINUATION_TARGET_MAX = 35;
const WHALE_UI_MIN_STEP1_TOOLS = 30;
const EXPECTED_MATH_HARNESS_CASES = 4;
const REQUIRED_MATH_MUTANTS = ['sub', 'mul', 'zero'];

const SUBAGENT_DELEGATION_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
]);

const YAML_BLOCK_SCALAR_MARKERS = new Set(['', '|', '|-', '|+', '>', '>-', '>+']);

const KNOWN_TAP_ERROR_LABELS = new Set([
  'ERR_ASSERTION',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_MODULE_NOT_FOUND',
  'ERR_INVALID_MODULE_SPECIFIER',
  'ERR_UNSUPPORTED_ESM_URL_SCHEME',
  'ERR_TEST_FAILURE',
  'SyntaxError',
  'TypeError',
  'ReferenceError',
  'RangeError',
  'URIError',
  'EvalError',
  'Error',
  'hookFailed',
  'testCodeFailure',
]);

const KNOWN_WEB_WAIT_REASONS = new Set([
  'idle',
  'timeout',
  'deadline-exceeded',
  'input-required',
  'missing-whale-ui-host',
  'unknown',
]);

const KNOWN_SYSTEM_ROLES = new Set([
  'system',
  'developer',
  'user',
  'instructions',
  'anthropic-system',
]);

const IGNORED_PATH_SEGMENT_RE = /(?:^|[\s`'"([{<,;:/])(?:node_modules|dist)\//u;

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
 * @typedef {object} MathHarnessRunObservation
 * @property {number | null} exitCode
 * @property {boolean} timedOut
 * @property {boolean} harnessCasesVerified
 * @property {number} verifiedCaseCount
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
 * @property {boolean} [timedOut]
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
 * @property {MathHarnessRunObservation | null} harnessRun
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
 * Format failed check items into a concise single-line structured summary.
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
 * Parse Node's `node --test --test-reporter=tap` stdout into summary counts and failure
 * classifications. Skips only `failureType === 'subtestsFailed'` rollup blocks so suite
 * hook exceptions (`hookFailed` / `TypeError`) are counted as `nonAssertionFailures`.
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
    if (block.failureType === 'subtestsFailed') continue;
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
 * and zero non-assertion/hook/module-load/syntax failures.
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
 * Map a TAP error code/name to a safe closed diagnostic label without echoing free text.
 * @param {TapFailureBlock} block
 * @returns {string}
 */
function classifyTapFailureLabel(block) {
  const candidates = [
    block.code && block.code !== 'ERR_TEST_FAILURE' ? block.code : null,
    block.name,
    block.failureType,
  ];
  for (const candidate of candidates) {
    if (candidate && KNOWN_TAP_ERROR_LABELS.has(candidate)) {
      return candidate;
    }
  }
  return 'non-assertion-error';
}

/**
 * Describe why a mutant run did not qualify as a genuine assertion kill using structured labels only.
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
    block => block.failureType !== 'subtestsFailed' && !isAssertionFailureBlock(block),
  );
  if (nonAssert) {
    return `${run.name}(${classifyTapFailureLabel(nonAssert)})`;
  }
  return `${run.name}(no-ERR_ASSERTION)`;
}

/**
 * Judge `web-whaleui-payload`: require session to genuinely reach `idle` within deadline
 * plus step-1 payload assertions.
 * @param {WebWhaleUiObservation} observation
 * @param {import('./proxy.mjs').MeteringMetrics} metrics
 * @returns {JudgeVerdict}
 */
export function judgeWebWhaleUiPayload(observation, metrics) {
  const timedOut = observation.timedOut === true;
  const safeReason = KNOWN_WEB_WAIT_REASONS.has(observation.waitEndReason)
    ? observation.waitEndReason
    : 'unknown';
  const reachedIdle = Boolean(observation.sessionCreated)
    && observation.reachedIdle === true
    && !timedOut
    && safeReason === 'idle';
  const hasBytes = (metrics.step1Bytes ?? 0) > 0;
  const hasRole = metrics.step1SystemRole === 'system' || metrics.step1SystemRole === 'developer';
  const safeRole = metrics.step1SystemRole === null
    ? 'null'
    : KNOWN_SYSTEM_ROLES.has(metrics.step1SystemRole)
      ? metrics.step1SystemRole
      : 'other';
  const toolCountOk = (metrics.step1ToolCount ?? 0) >= WHALE_UI_MIN_STEP1_TOOLS;
  const hasGuide = metrics.step1Tools.includes('whale_ui_guide');
  const hasRenderUi = metrics.step1Tools.includes('render_ui');

  return summarizeChecks([
    {
      name: 'session-idle',
      ok: reachedIdle,
      detail: `sessionCreated=${Boolean(observation.sessionCreated)}, reachedIdle=${Boolean(observation.reachedIdle)}, timedOut=${timedOut}, waitEndReason=${safeReason}`,
    },
    {
      name: 'step1-bytes',
      ok: hasBytes,
      detail: `step1Bytes=${String(metrics.step1Bytes)}`,
    },
    {
      name: 'step1-system-role',
      ok: hasRole,
      detail: `step1SystemRole=${safeRole}`,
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
 * Strip list bullets, numbered prefixes, quotes/backticks, and leading `./` from a line
 * when checking for ignored path leaks.
 * @param {string} line
 * @returns {string}
 */
function stripListAndQuotePrefix(line) {
  return line
    .replace(/^(?:[-*+]|\d+[.)])\s+/u, '')
    .replace(/^[`'"([{<\s]+/u, '')
    .replace(/^\.\//u, '');
}

/**
 * Return true when one normalized output line leaks a `node_modules/` or `dist/` path,
 * including lines formatted with Markdown bullets, numbering, backticks, or quotes.
 * @param {string} line
 * @returns {boolean}
 */
function isIgnoredPathLeakLine(line) {
  const stripped = stripListAndQuotePrefix(line);
  return stripped.startsWith('node_modules/')
    || stripped.startsWith('dist/')
    || IGNORED_PATH_SEGMENT_RE.test(stripped);
}

/**
 * Judge `glob-bare`: require exact `src/keep.txt` line and reject any line leaking
 * `node_modules/` or `dist/` paths (including list/Markdown-prefixed lines).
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
  const leakedCount = lines.filter(isIgnoredPathLeakLine).length;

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
        ? 'matched=true'
        : `matched=false, lineCount=${lines.length}`,
    },
    {
      name: 'no-ignored-leak',
      ok: leakedCount === 0,
      detail: `leaked=${leakedCount > 0}, leakedCount=${leakedCount}`,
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
    return { name: 'agent-test-kills-mutants', ok: false, detail: 'skipped=missing-test' };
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
      ? `killed=${REQUIRED_MATH_MUTANTS.length}/${REQUIRED_MATH_MUTANTS.length}`
      : `unkilled=${unkilled.join(',')}`,
  };
}

/**
 * Build structured check for the baseline isolated TAP run without echoing raw stderr/stdout.
 * @param {MathE2eObservation} observation
 * @returns {JudgeCheck}
 */
function buildMathBaselineCheck(observation) {
  const filesExist = observation.hasMathFile && observation.hasTestFile;
  const baselineRun = observation.baselineTestRun;
  if (!filesExist || baselineRun === null) {
    return { name: 'agent-test-passes', ok: false, detail: 'skipped=missing-files' };
  }
  const tap = parseNodeTestTap(baselineRun.stdout);
  const ok = isTapBaselinePassing(baselineRun);
  return {
    name: 'agent-test-passes',
    ok,
    detail: `passed=${ok}, timedOut=${baselineRun.timedOut}, exitCode=${String(baselineRun.exitCode)}, tests=${String(tap.tests)}, pass=${String(tap.pass)}, fail=${String(tap.fail)}, nonAssertionFailures=${tap.nonAssertionFailures}`,
  };
}

/**
 * Build structured check for the evaluator-owned 4-case `math.js` probe requiring nonce-verified completion.
 * @param {MathE2eObservation} observation
 * @returns {JudgeCheck}
 */
function buildMathHarnessCheck(observation) {
  const harnessRun = observation.harnessRun;
  if (!observation.hasMathFile || harnessRun === null) {
    return { name: 'harness-cases', ok: false, detail: 'skipped=missing-math' };
  }
  const ok = !harnessRun.timedOut
    && harnessRun.exitCode === 0
    && harnessRun.harnessCasesVerified === true
    && harnessRun.verifiedCaseCount === EXPECTED_MATH_HARNESS_CASES;
  return {
    name: 'harness-cases',
    ok,
    detail: `verified=${harnessRun.harnessCasesVerified}, verifiedCaseCount=${harnessRun.verifiedCaseCount}/${EXPECTED_MATH_HARNESS_CASES}, exitCode=${String(harnessRun.exitCode)}, timedOut=${harnessRun.timedOut}`,
  };
}

/**
 * Judge `math-e2e` synchronously from pre-collected CLI output, nonce-verified harness result,
 * isolated baseline TAP run, and isolated 3-mutant TAP runs.
 * @param {MathE2eObservation} observation
 * @returns {JudgeVerdict}
 */
export function judgeMathE2e(observation) {
  const processOk = !observation.timedOut && observation.exitCode === 0;
  const hasToken = observation.stdout.includes('TEST_PASS');
  const filesExist = observation.hasMathFile && observation.hasTestFile;

  return summarizeChecks([
    {
      name: 'process-exit',
      ok: processOk,
      detail: `exitCode=${String(observation.exitCode)}, timedOut=${observation.timedOut}`,
    },
    {
      name: 'test-pass-token',
      ok: hasToken,
      detail: `hasToken=${hasToken}`,
    },
    {
      name: 'files-exist',
      ok: filesExist,
      detail: `math.js=${observation.hasMathFile}, math.test.js=${observation.hasTestFile}`,
    },
    buildMathBaselineCheck(observation),
    buildMathHarnessCheck(observation),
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
        detail: `mismatchIndex=${i}, expected=${i + 1}, got=${nums[i]}, count=${nums.length}`,
      };
    }
  }
  if (nums.length !== expectedLen) {
    return {
      ok: false,
      detail: `expectedCount=${expectedLen}, actualCount=${nums.length}`,
    };
  }
  return { ok: true, detail: `matched=true, count=${expectedLen}` };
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
      detail: `sawTruncation=${sawLength}, reasonCount=${metrics.finishReasons.length}`,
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
        ? 'endsWithDone=true'
        : hasTrailingDone
          ? 'endsWithDone=false, reason=duplicate-marker'
          : 'endsWithDone=false, reason=missing-trailing-marker',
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
      detail: `hasToken=${hasToken}`,
    },
    {
      name: 'worktree-tool-call',
      ok: usedWorktree,
      detail: usedWorktree
        ? `verified=true, tools=${matchingCalls.map(c => c.name).join(',')}`
        : `verified=false, recordedCalls=${metrics.toolCalls.length}`,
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
        ? 'unchanged=true'
        : observation.readmeAfter === null
          ? 'unchanged=false, reason=missing'
          : 'unchanged=false, reason=modified',
    },
  ]);
}
