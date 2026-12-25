/**
 * Per-tool value-taking flag tables and shared flag-value extractor for
 * verification command argument validation.
 */

const VITEST_JEST_VALUE_FLAGS = Object.freeze(new Set([
  '-t', '--testnamepattern', '--maxworkers', '--max-workers',
]));

export const VERIFY_VALUE_FLAGS = Object.freeze({
  packageManager: Object.freeze(new Set([
    '-t', '-g', '-k', '--test-name-pattern', '--testnamepattern',
    '--grep', '--filter', '--timeout', '--maxworkers', '--max-workers',
  ])),
  node: Object.freeze(new Set([
    '--test-name-pattern', '--test-skip-pattern', '--test-concurrency',
    '--test-shard', '--test-timeout',
  ])),
  jsTool: Object.freeze({
    vitest: VITEST_JEST_VALUE_FLAGS,
    jest: VITEST_JEST_VALUE_FLAGS,
    mocha: Object.freeze(new Set([
      '-g', '--grep', '-t', '--timeout', '-j', '--jobs',
    ])),
  }),
  python: Object.freeze(new Set([
    '-k', '--timeout',
  ])),
  cargo: Object.freeze(new Set([
    '--test', '--bin', '--package', '--features', '-j', '--jobs',
  ])),
  go: Object.freeze(new Set([
    '-run', '--run', '-count', '--count', '-timeout', '--timeout',
  ])),
  dotnet: Object.freeze(new Set([
    '--filter',
  ])),
});

/**
 * Determine whether a flag takes a value under the given tool table.
 * Short flags match case-sensitively; long flags (`--...`) match case-insensitively.
 * @param {ReadonlySet<string> | null | undefined} table
 * @param {string} name
 * @param {string} [lower]
 * @returns {boolean}
 */
export function takesValue(table, name, lower = name.toLowerCase()) {
  if (!table) return false;
  return name.startsWith('--') ? table.has(lower) : table.has(name);
}

/**
 * Validate and extract a value for a value-taking flag.
 * Supports both inline (`--flag=val`) and separate (`--flag val`) forms.
 * Inline empty values (`--flag=`) are allowed without consuming the next argument.
 * @param {string} name
 * @param {string | null | undefined} inline
 * @param {string | undefined} nextArg
 * @returns {{ error: string, consumeNext: boolean }}
 */
export function takeFlagValue(name, inline, nextArg) {
  if (inline !== null && inline !== undefined) {
    if (inline === '') return { error: '', consumeNext: false };
    if (inline.startsWith('-')) {
      return { error: `Flag "${name}" value "${inline}" must not start with "-".`, consumeNext: false };
    }
    return { error: '', consumeNext: false };
  }
  if (nextArg === undefined || nextArg === '') {
    return { error: `Flag "${name}" requires a value.`, consumeNext: false };
  }
  if (nextArg.startsWith('-')) {
    return { error: `Flag "${name}" value "${nextArg}" must not start with "-".`, consumeNext: false };
  }
  return { error: '', consumeNext: true };
}
