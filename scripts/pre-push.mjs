#!/usr/bin/env node
/**
 * Cross-platform opt-in pre-push early-feedback hook invoked by `.githooks/pre-push`.
 *
 * Runs repo-wide consistency checks before pushing when enabled:
 * 1. `npm run docs:check`
 * 2. `npm run check:guards`
 * 3. `npm run check:generated`
 *
 * Activation (opt-in by default so ordinary pushes stay fast; CI remains mandatory):
 *   - Persistently enable: `node scripts/install-hooks.mjs --enable-pre-push`
 *     (sets `git config --local wisle.hooks.prePush true`)
 *   - One-shot enable:     `WISLE_PRE_PUSH=1 git push` or `node scripts/pre-push.mjs --run`
 *   - One-shot skip:       `WISLE_SKIP_PRE_PUSH=1 git push` or `WISLE_PRE_PUSH=0 git push`
 *   - Customize checks:    `WISLE_PRE_PUSH_CHECKS=docs:check,check:guards,check:generated`
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/gate.mjs';
import { isCiEnvironment } from './install-hooks.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PRE_PUSH_GIT_CONFIG_KEY = 'wisle.hooks.prePush';
export const DEFAULT_PRE_PUSH_CHECKS = Object.freeze([
  'docs:check',
  'check:guards',
  'check:generated',
]);

/**
 * @param {string | undefined} raw
 * @returns {boolean | null}
 */
function parseTriState(raw) {
  if (raw === undefined || raw === null) return null;
  const norm = String(raw).trim().toLowerCase();
  if (!norm) return null;
  if (norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on') return true;
  if (norm === '0' || norm === 'false' || norm === 'no' || norm === 'off') return false;
  return null;
}

/**
 * Read local git config `wisle.hooks.prePush`.
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
export function readPrePushGitConfig(root, env = process.env) {
  const result = spawnSync('git', ['config', '--local', '--get', PRE_PUSH_GIT_CONFIG_KEY], {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return false;
  return parseTriState(result.stdout) === true;
}

/**
 * Parse `WISLE_PRE_PUSH_CHECKS` into an ordered npm script list.
 * @param {string | undefined} raw
 * @returns {string[]}
 */
export function parsePrePushChecks(raw) {
  if (raw === undefined || String(raw).trim() === '') {
    return [...DEFAULT_PRE_PUSH_CHECKS];
  }
  return String(raw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Decide whether pre-push checks should execute and which npm scripts to run.
 * @param {{
 *   root?: string,
 *   env?: NodeJS.ProcessEnv,
 *   args?: string[],
 *   readGitConfig?: (root: string, env: NodeJS.ProcessEnv) => boolean,
 * }} [options]
 * @returns {{ enabled: boolean, reason: string, checks: string[] }}
 */
export function resolvePrePushConfig(options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const env = options.env ?? process.env;
  const args = options.args ?? [];
  const readConfig = options.readGitConfig ?? readPrePushGitConfig;
  const checks = parsePrePushChecks(env.WISLE_PRE_PUSH_CHECKS);

  if (args.includes('--run')) {
    return { enabled: true, reason: 'cli-flag', checks };
  }
  if (parseTriState(env.WISLE_SKIP_PRE_PUSH) === true) {
    return { enabled: false, reason: 'env-skip', checks };
  }
  const explicitEnv = parseTriState(env.WISLE_PRE_PUSH);
  if (explicitEnv === true) {
    return { enabled: true, reason: 'env-enable', checks };
  }
  if (explicitEnv === false) {
    return { enabled: false, reason: 'env-disable', checks };
  }
  if (isCiEnvironment(env)) {
    return { enabled: false, reason: 'ci', checks };
  }
  if (readConfig(root, env)) {
    return { enabled: true, reason: 'git-config', checks };
  }
  return { enabled: false, reason: 'opt-in-default', checks };
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, shell: boolean }} options
 * @returns {number}
 */
function defaultRunStep(command, args, { cwd, env, shell }) {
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
 * Execute configured opt-in pre-push checks in fail-fast order.
 * @param {{
 *   root?: string,
 *   env?: NodeJS.ProcessEnv,
 *   args?: string[],
 *   log?: (msg: string) => void,
 *   readGitConfig?: (root: string, env: NodeJS.ProcessEnv) => boolean,
 *   runStep?: (cmd: string, args: string[], opts: { cwd: string, env: NodeJS.ProcessEnv, shell: boolean }) => number,
 * }} [options]
 * @returns {number}
 */
export function runPrePush(options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const env = options.env ?? process.env;
  const args = options.args ?? [];
  const log = options.log ?? ((msg) => console.log(msg));
  const runStep = options.runStep ?? defaultRunStep;

  if (args.includes('--help') || args.includes('-h')) {
    log([
      'Usage: node scripts/pre-push.mjs [--run]',
      `Default checks: ${DEFAULT_PRE_PUSH_CHECKS.join(', ')}`,
      'Enable persistently: node scripts/install-hooks.mjs --enable-pre-push',
      'One-shot enable:     WISLE_PRE_PUSH=1 git push',
      'One-shot skip:       WISLE_SKIP_PRE_PUSH=1 git push (or WISLE_PRE_PUSH=0)',
      'Customize checks:    WISLE_PRE_PUSH_CHECKS=docs:check,check:guards,check:generated',
    ].join('\n'));
    return 0;
  }

  const config = resolvePrePushConfig({
    root,
    env,
    args,
    readGitConfig: options.readGitConfig,
  });
  if (!config.enabled || config.checks.length === 0) {
    return 0;
  }

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const shell = process.platform === 'win32';
  for (const script of config.checks) {
    log(`[pre-push] running npm run ${script}`);
    const status = runStep(npmCmd, ['run', script], { cwd: root, env, shell });
    if (status !== 0) return status;
  }
  return 0;
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = runPrePush({ args: process.argv.slice(2) });
  } catch (error) {
    console.error(`[pre-push] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
