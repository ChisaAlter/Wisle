'use strict';

/**
 * Deterministic seeds for the property-based fuzz suite (*.fuzz.test.js).
 *
 * Plain runs — including CI — replay a stable seed derived from each
 * property's name, so a failure repeats on every rerun instead of appearing
 * at random. Two environment overrides:
 *
 *   FUZZ_SEED=<n>  run every property with exactly this seed
 *   FUZZ_RANDOM=1  draw a fresh random seed per property (scheduled hunts)
 *
 * fast-check already prints the seed and counterexample path in its failure
 * message; fuzzAssert appends the matching FUZZ_SEED reproduction hint.
 */

const crypto = require('node:crypto');
const fc = require('fast-check');

const NAME_PREFIX = 'whale-fuzz:';

function nameSeed(name) {
  return crypto.createHash('sha256').update(NAME_PREFIX + name).digest().readInt32LE(0);
}

function randomSeed() {
  return crypto.randomBytes(4).readInt32LE(0);
}

/** The seed one named property runs under the current environment. */
function fuzzSeed(name, env = process.env) {
  if (env.FUZZ_SEED !== undefined) {
    const seed = Number(env.FUZZ_SEED);
    if (!Number.isFinite(seed)) throw new Error(`FUZZ_SEED must be a number, got ${JSON.stringify(env.FUZZ_SEED)}`);
    return seed;
  }
  if (env.FUZZ_RANDOM === '1') return randomSeed();
  return nameSeed(name);
}

/**
 * fc.assert with a deterministic seed. `name` is a stable per-property label
 * (the test title); the default seed hashes it, so the same property always
 * replays the same cases. Works for property and asyncProperty alike.
 */
function fuzzAssert(property, name, params) {
  const seed = fuzzSeed(name);
  const annotate = (error) => {
    if (error instanceof Error) {
      error.message += `\nReproduce this exact run with: FUZZ_SEED=${seed}`;
    }
    throw error;
  };
  try {
    const out = fc.assert(property, { ...params, seed });
    return out && typeof out.then === 'function' ? out.catch(annotate) : out;
  } catch (error) {
    return annotate(error);
  }
}

const SEQUENCE_KEYS = new Set(['minCommands', 'maxCommands', 'size']);
const ORDERED_SIZES = ['xsmall', 'small', 'medium', 'large', 'xlarge'];
const ORDERED_RELATIVE_SIZES = ['-4', '-3', '-2', '-1', '=', '+1', '+2', '+3', '+4'];
const DEFAULT_FC_BASE_SIZE = 'small';
/** @type {Record<string, number>} */
const SIZE_UPPER_AT_ZERO = {
  xsmall: 1,
  small: 10,
  medium: 100,
  large: 1000,
  xlarge: 10000,
};

/**
 * Compute fast-check's actual maxGeneratedCommands ceiling for `fc.commands(arbs, { maxCommands, size })`
 * (fast-check calls maxGeneratedLengthFromSizeForArbitrary(size, 0, maxCommands, true)).
 * Rejects invalid size values with RangeError.
 *
 * @param {unknown} size
 * @param {number} maxCommands
 * @returns {number}
 */
function resolveMaxGeneratedCommands(size, maxCommands) {
  if (size === 'max') return maxCommands;
  if (typeof size !== 'string') {
    throw new RangeError(`commandSequence: invalid size ${JSON.stringify(size)}`);
  }
  /** @type {string} */
  let resolvedSize;
  if (Object.prototype.hasOwnProperty.call(SIZE_UPPER_AT_ZERO, size)) {
    resolvedSize = size;
  } else {
    const relIdx = ORDERED_RELATIVE_SIZES.indexOf(size);
    if (relIdx === -1) {
      throw new RangeError(`commandSequence: invalid size ${JSON.stringify(size)}`);
    }
    const configuredBase = typeof fc.readConfigureGlobal === 'function'
      ? fc.readConfigureGlobal()?.baseSize
      : undefined;
    const baseSize = configuredBase ?? DEFAULT_FC_BASE_SIZE;
    const baseIdx = ORDERED_SIZES.indexOf(baseSize);
    if (baseIdx === -1) {
      throw new RangeError(`commandSequence: invalid global baseSize ${JSON.stringify(baseSize)}`);
    }
    const targetIdx = Math.max(0, Math.min(ORDERED_SIZES.length - 1, baseIdx + relIdx - 4));
    resolvedSize = ORDERED_SIZES[targetIdx];
  }
  return Math.min(SIZE_UPPER_AT_ZERO[resolvedSize], maxCommands);
}

/**
 * The only sanctioned fc.commands entry point for state-machine tests.
 * fast-check 4 has no `minCommands` and silently ignores unknown constraint
 * keys, so the lower bound is enforced by filtering and every option name is
 * checked strictly. `size` defaults to 'medium' (the fast-check default,
 * 'small', rarely exceeds ten commands whatever maxCommands says).
 * Unsatisfiable combinations where fast-check's `size` caps generated length
 * below `minCommands` throw RangeError eagerly instead of spinning forever.
 *
 * @param {import('fast-check').Arbitrary<any>[]} commandArbs
 * @param {{ minCommands?: number, maxCommands: number, size?: import('fast-check').SizeForArbitrary }} options
 */
function commandSequence(commandArbs, options) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('commandSequence: options must be an object with maxCommands');
  }
  for (const key of Object.keys(options)) {
    if (!SEQUENCE_KEYS.has(key)) throw new TypeError(`commandSequence: unknown option ${key}`);
  }
  const { minCommands = 1, maxCommands, size = 'medium' } = options;
  if (!Number.isInteger(minCommands) || !Number.isInteger(maxCommands)
    || minCommands < 1 || maxCommands < minCommands) {
    throw new RangeError(`commandSequence: need 1 <= minCommands <= maxCommands, got ${minCommands}..${maxCommands}`);
  }
  const maxGenerated = resolveMaxGeneratedCommands(size, maxCommands);
  if (maxGenerated < minCommands) {
    throw new RangeError(
      `commandSequence: size ${JSON.stringify(size)} caps generated length at ${maxGenerated}, below minCommands=${minCommands}`,
    );
  }
  return fc.commands(commandArbs, { maxCommands, size })
    .filter((commands) => [...commands].length >= minCommands);
}

/**
 * Counts how often each command kind (its constructor name) actually ran.
 * fast-check only calls run() when check() passes, so a kind gated behind a
 * precondition can go unexercised for a whole property run; assertCovered
 * turns that into a failure. Kinds that ran but are missing from
 * `requiredKinds` fail too, so the list stays the complete command set.
 *
 * @param {string[]} requiredKinds
 */
function commandCoverage(requiredKinds) {
  const required = new Set(requiredKinds);
  const counts = new Map(requiredKinds.map((kind) => [kind, 0]));
  /** @param {import('fast-check').Arbitrary<any>} arb */
  const instrument = (arb) => arb.map((cmd) => ({
    /** @param {any} model */
    check: (model) => cmd.check(model),
    /** @param {any} model @param {any} real */
    run: (model, real) => {
      const kind = cmd.constructor.name;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      return cmd.run(model, real);
    },
    toString: () => cmd.toString(),
  }));
  return {
    instrument,
    /** @param {string} label */
    assertCovered(label) {
      const missing = [...counts].filter(([, n]) => n === 0).map(([kind]) => kind);
      const unlisted = [...counts.keys()].filter((kind) => !required.has(kind));
      const summary = JSON.stringify(Object.fromEntries(counts));
      if (unlisted.length) throw new Error(`${label}: ran unlisted command kinds ${unlisted.join(', ')}; counts=${summary}`);
      if (missing.length) throw new Error(`${label}: never executed ${missing.join(', ')}; counts=${summary}`);
    },
  };
}

module.exports = { fuzzAssert, fuzzSeed, commandSequence, commandCoverage };
