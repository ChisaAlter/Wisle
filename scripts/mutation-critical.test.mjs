import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixture } from './lib/fixture.mjs';
import { mutate, runCampaign } from './mutation-critical.mjs';
import { modules } from './mutation/critical-boundaries.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const fixtures = (t, body = 'assert.equal(value, 1);') => makeFixture(t, {
  'policy.js': 'module.exports = 1;\n',
  'policy.test.cjs': `const test = require('node:test'); const assert = require('node:assert/strict'); const value = require('./policy.js'); test('policy', () => { ${body} });`,
});
const temps = () => readdirSync(tmpdir()).filter(name => name.startsWith('whale-mutation-')).sort();

test('mutation locations fail closed when the source no longer matches uniquely', () => {
  assert.throws(() => mutate('guard guard', { id: 'bad', before: 'guard', after: 'allow' }), /found 2/);
  assert.throws(() => mutate('new policy', { id: 'bad', before: 'guard', after: 'allow' }), /found 0/);
});

test('LF templates apply to CRLF sources and keep the source line endings', () => {
  const mutation = { id: 'unknown', before: '\n  return null;\n}', after: '\n  return ROLE;\n}' };
  const crlf = 'function f() {\r\n  if (x) return 1;\r\n  return null;\r\n}\r\n';
  assert.equal(mutate(crlf, mutation), 'function f() {\r\n  if (x) return 1;\r\n  return ROLE;\r\n}\r\n');
  assert.equal(mutate(crlf.replace(/\r\n/g, '\n'), mutation), 'function f() {\n  if (x) return 1;\n  return ROLE;\n}\n');
  assert.throws(() => mutate(`${crlf}${crlf}`, mutation), /found 2/, 'normalizing endings keeps the uniqueness check');
  assert.equal(mutate('a\r\nb\r\nb\r\n', { id: 'second', before: 'b\n', after: 'c\n', occurrence: 1 }), 'a\r\nb\r\nc\r\n');
});

// Pure string check of the real manifest against the current sources, in both
// checkout styles (Linux CI checks out LF, Windows autocrlf checks out CRLF).
test('every critical-boundary template matches the current source exactly once in LF and CRLF', () => {
  assert.equal(modules.flatMap(item => item.mutations).length, 30);
  for (const item of modules) {
    const lf = readFileSync(join(ROOT, item.file), 'utf8').replace(/\r\n/g, '\n');
    for (const [style, source] of [['LF', lf], ['CRLF', lf.replace(/\n/g, '\r\n')]]) {
      const eol = style === 'LF' ? '\n' : '\r\n';
      for (const mutation of item.mutations) {
        const label = `${item.file} / ${mutation.id} (${style})`;
        const matches = source.split(mutation.before.replace(/\r?\n/g, eol)).length - 1;
        if (mutation.occurrence === undefined) assert.equal(matches, 1, `${label} must match exactly once`);
        else assert.ok(matches > mutation.occurrence, `${label} must reach occurrence ${mutation.occurrence}`);
        const mutant = mutate(source, mutation);
        assert.notEqual(mutant, source, `${label} changes the source`);
        if (style === 'CRLF') assert.doesNotMatch(mutant, /(?<!\r)\n/, `${label} keeps CRLF endings`);
      }
    }
  }
});

test('campaign uses existing tests, reports registered equivalents and preserves the source', async (t) => {
  const root = fixtures(t);
  const before = temps();
  const output = join(root, 'report.json');
  const results = await runCampaign([{ file: 'policy.js', test: 'policy.test.cjs', mutations: [
    { id: 'fault', before: 'exports = 1', after: 'exports = 2' },
    { id: 'equivalent', before: 'exports = 1', after: 'exports = (1)', equivalent: 'parentheses do not change the value' },
  ] }], { root, output });
  assert.deepEqual(results.map(row => row.outcome), ['detected', 'survived']);
  assert.deepEqual(results[0].failingTests, ['policy']);
  assert.equal(readFileSync(join(root, 'policy.js'), 'utf8'), 'module.exports = 1;\n');
  const report = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(report.results.length, 2);
  assert.deepEqual(report.results.map(row => row.equivalent), [null, 'parentheses do not change the value']);
  assert.deepEqual(temps(), before, 'the owned environment was reclaimed');
});

test('unexplained survivors are refused while preserving the report and reclaiming temp dirs', async (t) => {
  const root = fixtures(t);
  const before = temps();
  const output = join(root, 'report.json');
  await assert.rejects(() => runCampaign([{ file: 'policy.js', test: 'policy.test.cjs', mutations: [
    { id: 'unexplained', before: 'exports = 1', after: 'exports = (1)' },
    { id: 'blank-reason', before: 'exports = 1', after: 'exports = +1', equivalent: '   ' },
  ] }], { root, output }), /unexplained survivor: policy\.js \/ unexplained[\s\S]*unexplained survivor: policy\.js \/ blank-reason/);
  const report = JSON.parse(readFileSync(output, 'utf8'));
  assert.deepEqual(report.results.map(row => row.equivalent), [null, null]);
  assert.deepEqual(temps(), before);
});

test('stale equivalence claims on detected mutants are refused', async (t) => {
  const root = fixtures(t);
  const before = temps();
  await assert.rejects(() => runCampaign([{ file: 'policy.js', test: 'policy.test.cjs', mutations: [
    { id: 'stale', before: 'exports = 1', after: 'exports = 2', equivalent: 'outdated claim' },
  ] }], { root }), /stale equivalence: policy\.js \/ stale/);
  assert.deepEqual(temps(), before);
});

test('a failing baseline aborts rather than crediting mutations and reclaims its environment', async (t) => {
  const root = fixtures(t, 'assert.equal(value, 2);');
  const before = temps();
  const output = join(root, 'report.json');
  await assert.rejects(() => runCampaign([{ file: 'policy.js', test: 'policy.test.cjs', mutations: [] }], { root, output }), /Baseline failed/);
  assert.equal(existsSync(output), false);
  assert.deepEqual(temps(), before);
});

test('syntax-invalid mutations are errors rather than detected policy faults', async (t) => {
  const root = fixtures(t);
  const before = temps();
  await assert.rejects(() => runCampaign([{ file: 'policy.js', test: 'policy.test.cjs', mutations: [
    { id: 'syntax', before: 'exports = 1', after: 'exports = (' },
  ] }], { root }), /invalid mutation/);
  assert.deepEqual(temps(), before);
});

test('a mutant that crashes the process is an infrastructure error and cleans up', async (t) => {
  const root = fixtures(t);
  const before = temps();
  await assert.rejects(() => runCampaign([{ file: 'policy.js', test: 'policy.test.cjs', mutations: [
    { id: 'crash', before: 'module.exports = 1;', after: 'process.exit(2);' },
  ] }], { root }), /test infrastructure failure/);
  assert.deepEqual(temps(), before);
});

test('a timed-out mutation is not credited and its environment is reclaimed', async (t) => {
  const root = fixtures(t);
  const before = temps();
  await assert.rejects(() => runCampaign([{ file: 'policy.js', test: 'policy.test.cjs', mutations: [
    { id: 'hang', before: 'module.exports = 1;', after: 'while (true) {}' },
  ] }], { root, timeoutMs: 2000 }), /test infrastructure failure/);
  assert.deepEqual(temps(), before);
});
