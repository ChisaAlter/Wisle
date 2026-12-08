#!/usr/bin/env node
// #450: run the existing tests against one deliberate fault at a time. Source
// files remain untouched; a child-only CommonJS loader compiles the candidate.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withOwnedTempDir } from '../src/shared/fs-safe.js';
import { modules } from './mutation/critical-boundaries.mjs';

/**
 * One deliberate fault. `equivalent` records why a surviving mutant cannot
 * change observable behavior; any other survivor fails the campaign.
 * @typedef {{id: string, before: string, after: string, occurrence?: number, equivalent?: string}} Mutation
 */
/** @typedef {{file: string, test: string, mutations: Mutation[]}} MutationModule */
/** @typedef {{root?: string, output?: string, timeoutMs?: number}} CampaignOptions */
/** @typedef {{file: string, id: string, outcome: 'survived' | 'detected', failures: number, failingTests: string[], equivalent: string | null}} MutationRecord */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Templates are written with LF; the checked-out source may be CRLF (Windows
 * autocrlf). Both sides follow the source's line endings so a template keeps
 * matching exactly once and the mutant keeps the file's original endings.
 * @param {string} source @param {Mutation} mutation
 */
export function mutate(source, { id, before, after, occurrence }) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  /** @param {string} text */
  const toEol = (text) => text.replace(/\r?\n/g, eol);
  const needle = toEol(before);
  const replacement = toEol(after);
  const parts = source.split(needle);
  if (occurrence === undefined && parts.length !== 2) {
    throw new Error(`${id}: expected one edit location, found ${parts.length - 1}`);
  }
  if (occurrence !== undefined) {
    if (parts.length <= occurrence + 1) throw new Error(`${id}: edit location missing`);
    return parts.slice(0, occurrence + 1).join(needle) + replacement + parts.slice(occurrence + 1).join(needle);
  }
  return parts[0] + replacement + parts[1];
}

/**
 * @param {string | undefined} reason
 * @returns {string | null}
 */
function normalizeEquivalent(reason) {
  return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
}

/**
 * Survivors without a recorded equivalence reason are untested policy; a
 * recorded reason on a detected mutant is stale and must be removed.
 * @param {MutationRecord[]} results
 */
function assertSurvivorsReviewed(results) {
  const unexplained = results.filter(item => item.outcome === 'survived' && !item.equivalent);
  const stale = results.filter(item => item.outcome === 'detected' && Boolean(item.equivalent));
  if (!unexplained.length && !stale.length) return;
  const lines = [
    ...unexplained.map(item => `unexplained survivor: ${item.file} / ${item.id} — add a test that detects it, or record why it is equivalent`),
    ...stale.map(item => `stale equivalence: ${item.file} / ${item.id} is detected; remove its equivalent reason`),
  ];
  throw new Error(`Mutation gate failed:\n${lines.join('\n')}`);
}

/** @param {MutationModule[]} plan @param {CampaignOptions} [options] */
export async function runCampaign(plan, { root = ROOT, output, timeoutMs = 20000 } = {}) {
  return withOwnedTempDir('whale-mutation-', (owned) => {
    const results = [];
    /** @param {string} test @param {string} [preload] */
    const run = (test, preload) => spawnSync(process.execPath,
      [...(preload ? ['--require', preload] : []), '--test', '--test-isolation=none', '--test-reporter=tap', test], {
        cwd: root, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: owned, TMP: owned, TEMP: owned },
      });
    for (const item of plan) {
      const baseline = run(item.test);
      if (baseline.error || baseline.status !== 0 || !/^# tests [1-9]\d*$/m.test(baseline.stdout)) {
        throw new Error(`Baseline failed for ${item.test}: ${baseline.error || baseline.stdout + baseline.stderr}`);
      }
      const source = readFileSync(join(root, item.file), 'utf8');
      for (const mutation of item.mutations) {
        const { id } = mutation;
        const candidate = join(owned, 'candidate.cjs');
        writeFileSync(candidate, mutate(source, mutation));
        const syntax = spawnSync(process.execPath, ['--check', candidate], { encoding: 'utf8' });
        if (syntax.status !== 0) throw new Error(`${item.file}/${id}: invalid mutation: ${syntax.stderr}`);
        const loader = join(owned, 'loader.cjs');
        writeFileSync(loader, `const Module = require('node:module');\nconst fs = require('node:fs');\nconst original = Module._extensions['.js'];\nModule._extensions['.js'] = (module, file) => {\n  if (file === ${JSON.stringify(resolve(root, item.file))}) module._compile(fs.readFileSync(${JSON.stringify(candidate)}, 'utf8'), file);\n  else original(module, file);\n};\n`);
        const result = run(item.test, loader);
        const text = result.stdout + result.stderr;
        const failures = Number(/^# fail (\d+)$/m.exec(text)?.[1] ?? 0);
        // Timeouts, crashes, and missing TAP summaries are harness errors,
        // never credited as detected mutations.
        if (result.error || !/^# tests \d+$/m.test(text) || (result.status !== 0 && failures === 0)) {
          throw new Error(`${item.file}/${id}: test infrastructure failure: ${result.error || text}`);
        }
        const equivalent = normalizeEquivalent(mutation.equivalent);
        /** @type {MutationRecord} */
        const record = { file: item.file, id, outcome: result.status === 0 ? 'survived' : 'detected', failures,
          failingTests: [...text.matchAll(/^not ok \d+ - (.+)$/gm)].map(match => match[1]),
          equivalent };
        results.push(record);
        process.stdout.write(`${record.outcome}${record.equivalent ? ' (registered equivalent)' : ''}: ${item.file} / ${id}\n`);
      }
    }
    if (output) {
      mkdirSync(dirname(resolve(output)), { recursive: true });
      writeFileSync(output, JSON.stringify({ modules: plan.map(item => item.file), results }, null, 2) + '\n');
    }
    assertSurvivorsReviewed(results);
    return results;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--output')) {
    throw new Error('Usage: node scripts/mutation-critical.mjs [--output <report.json>]');
  }
  try {
    const results = await runCampaign(modules, { output: args[1] });
    const detected = results.filter(item => item.outcome === 'detected').length;
    const survived = results.filter(item => item.outcome === 'survived').length;
    const equiv = results.filter(item => item.outcome === 'survived' && item.equivalent).length;
    console.log(`${results.length} mutations: ${detected} detected; ${survived} survived (${equiv} registered equivalent).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
