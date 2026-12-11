#!/usr/bin/env node
/**
 * Configure repository-local `core.hooksPath` to `.githooks` idempotently.
 * Skips silently in CI environments or when `.git` is absent.
 * Preserves any existing custom `core.hooksPath` with a warning.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/gate.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS_PATH = '.githooks';

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
export function isCiEnvironment(env = process.env) {
  return String(env.CI || '').toLowerCase() === 'true'
    || String(env.GITHUB_ACTIONS || '').toLowerCase() === 'true';
}

/**
 * @param {{
 *   root?: string,
 *   env?: NodeJS.ProcessEnv,
 *   warn?: (message: string) => void,
 * }} [options]
 * @returns {{ status: 'skipped-ci' | 'skipped-no-git' | 'skipped-no-git-bin' | 'already-set' | 'preserved-custom' | 'installed', hooksPath?: string }}
 */
export function installHooks(options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((message) => console.warn(message));

  if (isCiEnvironment(env)) {
    return { status: 'skipped-ci' };
  }
  if (!fs.existsSync(path.join(root, '.git'))) {
    return { status: 'skipped-no-git' };
  }

  const readResult = spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });

  if (readResult.error) {
    const code = /** @type {NodeJS.ErrnoException} */ (readResult.error).code;
    if (code === 'ENOENT') {
      warn('[hooks] git not found in PATH; skipping core.hooksPath setup.');
      return { status: 'skipped-no-git-bin' };
    }
    throw readResult.error;
  }

  const current = (readResult.stdout || '').trim();
  if (readResult.status === 0 && current === HOOKS_PATH) {
    return { status: 'already-set', hooksPath: current };
  }
  if (readResult.status === 0 && current.length > 0) {
    warn(`[hooks] Preserving custom core.hooksPath "${current}" (expected "${HOOKS_PATH}").`);
    return { status: 'preserved-custom', hooksPath: current };
  }
  if (readResult.status !== 0 && readResult.status !== 1) {
    throw new Error(`git config --local --get core.hooksPath failed (${readResult.status}): ${(readResult.stderr || '').trim()}`);
  }

  const writeResult = spawnSync('git', ['config', '--local', 'core.hooksPath', HOOKS_PATH], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (writeResult.error) throw writeResult.error;
  if (writeResult.status !== 0) {
    throw new Error(`git config --local core.hooksPath ${HOOKS_PATH} failed (${writeResult.status}): ${(writeResult.stderr || '').trim()}`);
  }
  return { status: 'installed', hooksPath: HOOKS_PATH };
}

if (isMain(import.meta.url)) {
  try {
    const result = installHooks();
    if (result.status === 'installed') {
      console.log(`[hooks] Configured git core.hooksPath=${HOOKS_PATH}`);
    }
  } catch (error) {
    console.error(`[hooks] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
