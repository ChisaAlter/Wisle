#!/usr/bin/env node
/**
 * Cross-platform pre-commit gate invoked by `.githooks/pre-commit`.
 * Runs strict checks in fail-fast order:
 * 1. ESLint on staged `.js`, `.mjs`, and `.cjs` files
 * 2. `npm run docs:check`
 * 3. `npm run check:guards`
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/gate.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JS_EXT_RE = /\.(?:js|mjs|cjs)$/i;

/**
 * List staged added, copied, modified, or renamed JS files present on disk.
 * @param {string} [root]
 * @returns {string[]}
 */
export function listStagedJsFiles(root = DEFAULT_ROOT) {
  const result = spawnSync(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    { cwd: root, encoding: 'utf8', windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git diff --cached failed (${result.status}): ${(result.stderr || '').trim()}`);
  }
  return (result.stdout || '')
    .split('\0')
    .filter((relPath) => relPath.length > 0 && JS_EXT_RE.test(relPath) && fs.existsSync(path.join(root, relPath)));
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, shell?: boolean }} options
 * @returns {number}
 */
function runStep(command, args, { cwd, env = process.env, shell = false }) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: 'inherit',
    shell,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

/**
 * Execute all pre-commit checks in strict fail-fast order.
 * @param {{ root?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {number}
 */
export function runPreCommit(options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const env = options.env ?? process.env;
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const useShell = process.platform === 'win32';

  const stagedJsFiles = listStagedJsFiles(root);
  if (stagedJsFiles.length > 0) {
    const eslintBin = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');
    if (!fs.existsSync(eslintBin)) {
      console.error('[pre-commit] ESLint is not installed. Run `npm run setup` (or `npm ci`) first.');
      return 1;
    }
    const lintStatus = runStep(
      process.execPath,
      [eslintBin, '--no-warn-ignored', ...stagedJsFiles],
      { cwd: root, env },
    );
    if (lintStatus !== 0) return lintStatus;
  }

  const docsStatus = runStep(npmCmd, ['run', 'docs:check'], { cwd: root, env, shell: useShell });
  if (docsStatus !== 0) return docsStatus;

  const guardsStatus = runStep(npmCmd, ['run', 'check:guards'], { cwd: root, env, shell: useShell });
  if (guardsStatus !== 0) return guardsStatus;

  return 0;
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = runPreCommit();
  } catch (error) {
    console.error(`[pre-commit] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
