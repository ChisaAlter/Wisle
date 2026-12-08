import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Same CJS instance fuzz.cjs uses, so fc.modelRun accepts its sequences.
const fc = require('fast-check');
const { commandSequence, commandCoverage } = require('./fuzz.cjs');

class Step {
  check() { return true; }
  run(model) { model.steps += 1; }
  toString() { return 'step'; }
}

class Gated {
  check(model) { return model.open; }
  run() {}
  toString() { return 'gated'; }
}

class Opener {
  check() { return true; }
  run(model) { model.open = true; }
  toString() { return 'open'; }
}

const step = fc.constant(null).map(() => new Step());
const gated = fc.constant(null).map(() => new Gated());
const opener = fc.constant(null).map(() => new Opener());

function runAll(coverage, arbs) {
  fc.assert(fc.property(
    commandSequence(arbs.map(coverage.instrument), { minCommands: 3, maxCommands: 8 }),
    (commands) => { fc.modelRun(() => ({ model: { steps: 0, open: false }, real: {} }), commands); },
  ), { seed: 7, numRuns: 30 });
}

test('commandSequence enforces the lower bound fast-check lacks', () => {
  const lengths = fc.sample(commandSequence([step], { minCommands: 3, maxCommands: 18 }), { seed: 12345, numRuns: 2000 })
    .map((commands) => [...commands].length);
  assert.equal(lengths.length, 2000);
  assert.ok(Math.min(...lengths) >= 3, `shortest ${Math.min(...lengths)}`);
  assert.ok(Math.max(...lengths) <= 18, `longest ${Math.max(...lengths)}`);
});

test('commandSequence rejects unknown option names and bad ranges', () => {
  assert.throws(() => commandSequence([step], { minCommand: 3, maxCommands: 8 }),
    { name: 'TypeError', message: 'commandSequence: unknown option minCommand' });
  assert.throws(() => commandSequence([step], undefined), { name: 'TypeError' });
  assert.throws(() => commandSequence([step], { minCommands: 0, maxCommands: 8 }), { name: 'RangeError' });
  assert.throws(() => commandSequence([step], { minCommands: 9, maxCommands: 8 }), { name: 'RangeError' });
  assert.throws(() => commandSequence([step], { minCommands: 3 }), { name: 'RangeError' });
  assert.throws(() => commandSequence([step], { minCommands: 2.5, maxCommands: 8 }), { name: 'RangeError' });
});

test('commandSequence eagerly rejects unsatisfiable size/minCommands combinations without hanging', () => {
  const started = performance.now();
  assert.throws(
    () => commandSequence([step], { minCommands: 2, maxCommands: 2, size: 'xsmall' }),
    { name: 'RangeError', message: /caps generated length at 1, below minCommands=2/ },
  );
  assert.throws(
    () => commandSequence([step], { minCommands: 11, maxCommands: 20, size: 'small' }),
    { name: 'RangeError', message: /caps generated length at 10, below minCommands=11/ },
  );
  assert.throws(
    () => commandSequence([step], { minCommands: 2, maxCommands: 2, size: '-1' }),
    { name: 'RangeError', message: /caps generated length at 1, below minCommands=2/ },
  );
  assert.throws(
    () => commandSequence([step], { minCommands: 101, maxCommands: 150 }),
    { name: 'RangeError', message: /caps generated length at 100, below minCommands=101/ },
  );
  assert.throws(
    () => commandSequence([step], { minCommands: 2, maxCommands: 5, size: /** @type {any} */ ('bogus') }),
    { name: 'RangeError', message: /invalid size/ },
  );
  assert.ok(performance.now() - started < 500, 'unsatisfiable combinations must reject immediately');

  // Satisfiable boundary sizes still sample cleanly.
  const xsmallLens = fc.sample(commandSequence([step], { minCommands: 1, maxCommands: 2, size: 'xsmall' }), { seed: 42, numRuns: 20 })
    .map((commands) => [...commands].length);
  assert.deepEqual(xsmallLens, Array(20).fill(1));

  const maxLens = fc.sample(commandSequence([step], { minCommands: 2, maxCommands: 2, size: 'max' }), { seed: 42, numRuns: 20 })
    .map((commands) => [...commands].length);
  assert.deepEqual(maxLens, Array(20).fill(2));
});

test('commandCoverage counts executed runs, not generated commands', () => {
  const coverage = commandCoverage(['Step', 'Gated']);
  runAll(coverage, [step, gated]);
  assert.throws(() => coverage.assertCovered('demo'),
    { message: /^demo: never executed Gated; counts=\{"Step":[1-9]\d*,"Gated":0\}$/ });
});

test('commandCoverage passes once every kind ran and flags unlisted kinds', () => {
  const full = commandCoverage(['Step', 'Gated', 'Opener']);
  runAll(full, [step, gated, opener]);
  full.assertCovered('full');

  const partial = commandCoverage(['Step']);
  runAll(partial, [step, opener]);
  assert.throws(() => partial.assertCovered('partial'), { message: /^partial: ran unlisted command kinds Opener;/ });
});
