import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '..');
const FAST_CHECK_IMPORT = /require\(\s*['"]fast-check['"]\s*\)|\bfrom\s+['"]fast-check['"]/;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

function findFastCheckTests(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) findFastCheckTests(path.join(dir, entry.name), found);
      continue;
    }
    if (!/\.test\.[cm]?[jt]s$/.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (FAST_CHECK_IMPORT.test(fs.readFileSync(full, 'utf8'))) {
      found.push(path.relative(ROOT, full).replace(/\\/g, '/'));
    }
  }
  return found.sort();
}

function extractNodeTestGlobs(workflow) {
  const globs = [];
  for (const job of Object.values(workflow?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      for (const line of String(step?.run ?? '').split(/\r?\n/)) {
        const match = line.match(/\bnode\s+--test\s+(.+)/);
        if (!match) continue;
        for (const token of match[1].match(/"[^"]+"|'[^']+'|\S+/g) ?? []) {
          if (token.startsWith('#')) break;
          if (token.startsWith('-')) continue;
          globs.push(token.replace(/^["']|["']$/g, ''));
        }
      }
    }
  }
  return globs;
}

test('fuzz workflow covers every fast-check test under src/', () => {
  const workflow = parse(fs.readFileSync(path.join(ROOT, '.github/workflows/fuzz.yml'), 'utf8'));
  const globs = extractNodeTestGlobs(workflow);
  assert.ok(globs.length > 0, 'fuzz.yml must invoke node --test with at least one glob');

  const files = findFastCheckTests(path.join(ROOT, 'src'));
  assert.ok(files.length > 0, 'expected fast-check tests under src/');

  const uncovered = files.filter((file) => !globs.some((glob) => path.posix.matchesGlob(file, glob)));
  assert.deepEqual(uncovered, [], `fast-check tests missing from fuzz.yml (${globs.join(', ')}): ${uncovered.join(', ')}`);
});

function assertFuzzWorkflowStepOrder(workflow) {
  const steps = workflow?.jobs?.fuzz?.steps ?? [];
  const findStep = (pattern) => steps.findIndex((step) => pattern.test(String(step?.run ?? '')));
  const ciIdx = findStep(/\bnpm\s+ci\s+--ignore-scripts\b/);
  const mutationIdx = findStep(/\bnpm\s+run\s+check:mutation\b/);
  const prepareRemoteIdx = findStep(/\bnpm\s+run\s+prepare:dshd-remote\b/);
  const fuzzIdx = findStep(/\bnode\s+--test\b/);

  assert.ok(ciIdx >= 0, 'fuzz.yml must run npm ci --ignore-scripts');
  assert.ok(mutationIdx >= 0, 'fuzz.yml must run npm run check:mutation');
  assert.ok(prepareRemoteIdx >= 0, 'fuzz.yml must run npm run prepare:dshd-remote');
  assert.ok(fuzzIdx >= 0, 'fuzz.yml must run node --test fuzz suite');

  assert.ok(ciIdx < mutationIdx, `npm ci --ignore-scripts (step ${ciIdx}) must run before check:mutation (step ${mutationIdx})`);
  assert.ok(ciIdx < prepareRemoteIdx, `npm ci --ignore-scripts (step ${ciIdx}) must run before prepare:dshd-remote (step ${prepareRemoteIdx})`);
  assert.ok(mutationIdx < fuzzIdx, `check:mutation (step ${mutationIdx}) must run before random fuzzing (step ${fuzzIdx})`);
  assert.ok(prepareRemoteIdx < fuzzIdx, `prepare:dshd-remote (step ${prepareRemoteIdx}) must run before random fuzzing (step ${fuzzIdx})`);
}

test('fuzz workflow runs npm ci, check:mutation, and prepare:dshd-remote in order before random fuzzing', () => {
  const workflow = parse(fs.readFileSync(path.join(ROOT, '.github/workflows/fuzz.yml'), 'utf8'));
  assertFuzzWorkflowStepOrder(workflow);

  const steps = workflow.jobs.fuzz.steps;
  const cloneWithSteps = (nextSteps) => ({ jobs: { fuzz: { steps: nextSteps } } });

  // Counterexample 1: check:mutation moved before npm ci --ignore-scripts
  const ciIdx = steps.findIndex((s) => /\bnpm\s+ci\s+--ignore-scripts\b/.test(String(s?.run ?? '')));
  const mutIdx = steps.findIndex((s) => /\bnpm\s+run\s+check:mutation\b/.test(String(s?.run ?? '')));
  const mutationBeforeCi = [...steps];
  const [mutStep] = mutationBeforeCi.splice(mutIdx, 1);
  mutationBeforeCi.splice(ciIdx, 0, mutStep);
  assert.throws(
    () => assertFuzzWorkflowStepOrder(cloneWithSteps(mutationBeforeCi)),
    /npm ci --ignore-scripts .* must run before check:mutation/,
  );

  // Counterexample 2: prepare:dshd-remote moved after random fuzzing
  const prepIdx = steps.findIndex((s) => /\bnpm\s+run\s+prepare:dshd-remote\b/.test(String(s?.run ?? '')));
  const prepareAfterFuzz = [...steps];
  const [prepStep] = prepareAfterFuzz.splice(prepIdx, 1);
  prepareAfterFuzz.push(prepStep);
  assert.throws(
    () => assertFuzzWorkflowStepOrder(cloneWithSteps(prepareAfterFuzz)),
    /prepare:dshd-remote .* must run before random fuzzing/,
  );

  // Counterexample 3: prepare:dshd-remote deleted
  const withoutPrepare = steps.filter((s) => !/\bnpm\s+run\s+prepare:dshd-remote\b/.test(String(s?.run ?? '')));
  assert.throws(
    () => assertFuzzWorkflowStepOrder(cloneWithSteps(withoutPrepare)),
    /fuzz\.yml must run npm run prepare:dshd-remote/,
  );
});
