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

test('fuzz workflow runs check:mutation before random fuzzing', () => {
  const workflow = parse(fs.readFileSync(path.join(ROOT, '.github/workflows/fuzz.yml'), 'utf8'));
  const steps = workflow?.jobs?.fuzz?.steps ?? [];
  const mutationIdx = steps.findIndex((step) => /\bnpm\s+run\s+check:mutation\b/.test(String(step?.run ?? '')));
  const fuzzIdx = steps.findIndex((step) => /\bnode\s+--test\b/.test(String(step?.run ?? '')));
  assert.ok(mutationIdx >= 0, 'fuzz.yml must run npm run check:mutation');
  assert.ok(fuzzIdx >= 0, 'fuzz.yml must run node --test fuzz suite');
  assert.ok(mutationIdx < fuzzIdx, `check:mutation (step ${mutationIdx}) must run before random fuzzing (step ${fuzzIdx})`);
});
