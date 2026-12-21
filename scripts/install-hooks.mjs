#!/usr/bin/env node
/**
 * Configure repository-local `core.hooksPath` to `.githooks` idempotently.
 * Skips silently in CI environments or when `.git` is absent.
 * Preserves any existing custom `core.hooksPath` with a warning.
 *
 * Hook layering:
 *   - `.githooks/pre-commit`: enabled automatically (fast staged checks; skip via `WISLE_SKIP_PRE_COMMIT=1`).
 *   - `.githooks/pre-push`:   opt-in early-feedback checks (`docs:check`, `check:guards`, `check:generated`).
 *     Enable persistently with `--enable-pre-push` (`git config --local wisle.hooks.prePush true`),
 *     disable with `--disable-pre-push`, or control per-push via `WISLE_PRE_PUSH=1|0` / `WISLE_SKIP_PRE_PUSH=1`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/gate.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS_PATH = '.githooks';
const HOOK_FILES = Object.freeze(['pre-commit', 'pre-push']);
const PRE_PUSH_CONFIG_KEY = 'wisle.hooks.prePush';

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
export function isCiEnvironment(env = process.env) {
  return String(env.CI || '').toLowerCase() === 'true'
    || String(env.GITHUB_ACTIONS || '').toLowerCase() === 'true';
}

/**
 * Ensure checked-in hook scripts are executable on POSIX systems.
 * @param {string} root
 */
function ensureHooksExecutable(root) {
  if (process.platform === 'win32') return;
  for (const name of HOOK_FILES) {
    const hookFile = path.join(root, HOOKS_PATH, name);
    if (!fs.existsSync(hookFile)) continue;
    try {
      const mode = fs.statSync(hookFile).mode & 0o777;
      if ((mode & 0o111) !== 0o111) {
        fs.chmodSync(hookFile, mode | 0o755);
      }
    } catch { /* best-effort on read-only mounts */ }
  }
}

/**
 * Set or clear local `wisle.hooks.prePush` git config and annotate result when requested.
 * @template {{ status: string, hooksPath?: string }} T
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 * @param {boolean | undefined} prePush
 * @param {T} result
 * @returns {T & { prePush?: boolean }}
 */
function applyPrePushOption(root, env, prePush, result) {
  if (typeof prePush !== 'boolean') return result;
  const value = prePush ? 'true' : 'false';
  const write = spawnSync('git', ['config', '--local', PRE_PUSH_CONFIG_KEY, value], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (write.error) throw write.error;
  if (write.status !== 0) {
    throw new Error(`git config --local ${PRE_PUSH_CONFIG_KEY} ${value} failed (${write.status}): ${(write.stderr || '').trim()}`);
  }
  return { ...result, prePush };
}

/**
 * Write `core.hooksPath=.githooks` into local git config.
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 */
function writeHooksPath(root, env) {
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
}

/**
 * @param {{
 *   root?: string,
 *   env?: NodeJS.ProcessEnv,
 *   warn?: (message: string) => void,
 *   prePush?: boolean,
 * }} [options]
 * @returns {{ status: 'skipped-ci' | 'skipped-no-git' | 'skipped-no-git-bin' | 'already-set' | 'preserved-custom' | 'installed', hooksPath?: string, prePush?: boolean }}
 */
export function installHooks(options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((message) => console.warn(message));

  if (isCiEnvironment(env)) return { status: 'skipped-ci' };
  if (!fs.existsSync(path.join(root, '.git'))) return { status: 'skipped-no-git' };

  ensureHooksExecutable(root);

  const readResult = spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });

  if (readResult.error) {
    if (/** @type {NodeJS.ErrnoException} */ (readResult.error).code === 'ENOENT') {
      warn('[hooks] git not found in PATH; skipping core.hooksPath setup.');
      return { status: 'skipped-no-git-bin' };
    }
    throw readResult.error;
  }

  const current = (readResult.stdout || '').trim();
  if (readResult.status === 0 && current === HOOKS_PATH) {
    return applyPrePushOption(root, env, options.prePush, { status: 'already-set', hooksPath: current });
  }
  if (readResult.status === 0 && current.length > 0) {
    warn(`[hooks] Preserving custom core.hooksPath "${current}" (expected "${HOOKS_PATH}").`);
    return { status: 'preserved-custom', hooksPath: current };
  }
  if (readResult.status !== 0 && readResult.status !== 1) {
    throw new Error(`git config --local --get core.hooksPath failed (${readResult.status}): ${(readResult.stderr || '').trim()}`);
  }

  writeHooksPath(root, env);
  return applyPrePushOption(root, env, options.prePush, { status: 'installed', hooksPath: HOOKS_PATH });
}

if (isMain(import.meta.url)) {
  try {
    const args = new Set(process.argv.slice(2));
    if (args.has('--enable-pre-push') && args.has('--disable-pre-push')) {
      throw new Error('Cannot pass both --enable-pre-push and --disable-pre-push');
    }
    const prePush = args.has('--enable-pre-push')
      ? true
      : (args.has('--disable-pre-push') ? false : undefined);
    const result = installHooks({ prePush });
    if (result.status === 'installed') {
      console.log(`[hooks] Configured git core.hooksPath=${HOOKS_PATH}`);
    }
    if (typeof result.prePush === 'boolean') {
      console.log(`[hooks] Configured ${PRE_PUSH_CONFIG_KEY}=${result.prePush}`);
    }
  } catch (error) {
    console.error(`[hooks] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
