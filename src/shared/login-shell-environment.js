'use strict';

/**
 * Login-shell environment probe for POSIX Desktop launches that inherit only
 * the session manager's environment (macOS Dock/Finder, Linux desktop entries).
 * Mirrors `vendor/deepseek-harness/apps/desktop/src/login-shell-environment.ts`
 * in CommonJS with a single-flight session cache.
 */

const { spawn } = require('node:child_process');
const { homedir, userInfo } = require('node:os');
const { signalProcessTree } = require('./process-tree');

const DEFAULT_LOGIN_SHELL_TIMEOUT_MS = 10_000;
const MIN_DURATION_MS = 1_000;
const MAX_DURATION_MS = 2_147_483_647;
const TIMEOUT_ENV_VAR = 'DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS';

const DELIMITER = '_DSH_SHELL_ENV_DELIMITER_';
const MARKER = Buffer.from(`\0${DELIMITER}\0`);
const DUMP = `printf '\\0%s\\0' '${DELIMITER}'; command env -0 || exit; printf '\\0%s\\0' '${DELIMITER}'; exit`;
const FALLBACK_SHELLS = ['/bin/zsh', '/bin/bash', '/bin/sh'];

/** Keep oh-my-zsh update prompts and tmux autostart plugins from blocking a non-terminal read. */
const PROBE_ENVIRONMENT = {
  DISABLE_AUTO_UPDATE: 'true',
  ZSH_TMUX_AUTOSTARTED: 'true',
  ZSH_TMUX_AUTOSTART: 'false',
};

/** Variables that describe the probe shell process rather than the user's configuration. */
const SHELL_SESSION_KEYS = new Set(['PWD', 'OLDPWD', 'SHLVL', '_', ...Object.keys(PROBE_ENVIRONMENT)]);

/** Desktop resolves paths and isolation flags before the read, so inherited launcher values always win. */
const LAUNCHER_OWNED_PREFIXES = ['DSH_', 'DSHD_', 'ELECTRON_'];

/**
 * @typedef {{ readonly timeoutMs: number }} DesktopLoginShellConfig
 * @typedef {{ readonly shell: string, readonly reason: string }} DesktopLoginShellFailure
 * @typedef {{ readonly environment: NodeJS.ProcessEnv, readonly failures: readonly DesktopLoginShellFailure[] }} DesktopLoginShellResult
 * @typedef {{
 *   readonly platform?: NodeJS.Platform,
 *   readonly shells?: readonly string[],
 *   readonly signal?: AbortSignal,
 *   readonly cwd?: string,
 * }} DesktopLoginShellReadOptions
 */

/** @type {NodeJS.ProcessEnv | null} */
let cachedLoginShellEnv = null;
/** @type {Promise<NodeJS.ProcessEnv> | null} */
let pendingLoginShellProbe = null;

/**
 * Resolve login-shell read settings.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {DesktopLoginShellConfig}
 */
function resolveDesktopLoginShellConfig(env = process.env) {
  const raw = env[TIMEOUT_ENV_VAR];
  const value = Number(raw ?? DEFAULT_LOGIN_SHELL_TIMEOUT_MS);
  if (!Number.isSafeInteger(value) || value < MIN_DURATION_MS || value > MAX_DURATION_MS) {
    throw new Error(`${TIMEOUT_ENV_VAR} must be an integer from ${MIN_DURATION_MS} through ${MAX_DURATION_MS}`);
  }
  return { timeoutMs: value };
}

/**
 * Candidate shells in order: the account record's login shell (not `$SHELL`),
 * then fixed system shells.
 * @param {() => { shell?: string | null }} [readUserInfo]
 * @returns {string[]}
 */
function loginShellCandidates(readUserInfo = userInfo) {
  /** @type {string | null} */
  let account = null;
  try {
    const info = readUserInfo();
    account = typeof info?.shell === 'string' ? info.shell : null;
  } catch {
    // No account record for this uid: fixed candidates only.
  }
  return [...new Set([...(account === null || account === '' ? [] : [account]), ...FALLBACK_SHELLS])];
}

/**
 * Extract the variables printed between the two delimiters of the dump command.
 * @param {string} stdout
 * @returns {Record<string, string> | undefined}
 */
function parseLoginShellOutput(stdout) {
  const parts = stdout.split('\0');
  const first = parts.indexOf(DELIMITER);
  const last = parts.lastIndexOf(DELIMITER);
  if (first === -1 || first === last) return undefined;
  /** @type {Record<string, string>} */
  const variables = {};
  for (const entry of parts.slice(first + 1, last)) {
    const separator = entry.indexOf('=');
    if (separator > 0) {
      variables[entry.slice(0, separator)] = entry.slice(separator + 1);
    }
  }
  return variables;
}

/**
 * Overlay login-shell variables on the inherited environment; shell values win
 * except for probe-session variables and launcher-owned `DSH_*` / `DSHD_*` /
 * `ELECTRON_*` names.
 * @param {NodeJS.ProcessEnv} base
 * @param {Record<string, string>} shell
 * @returns {NodeJS.ProcessEnv}
 */
function mergeLoginShellEnvironment(base, shell) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(shell)) {
    if (SHELL_SESSION_KEYS.has(key) || LAUNCHER_OWNED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * @param {string} shell
 * @param {NodeJS.ProcessEnv} base
 * @param {string} cwd
 * @param {number} timeoutMs
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<Record<string, string> | string>}
 */
function readShell(shell, base, cwd, timeoutMs, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve('aborted');
      return;
    }
    /** @type {import('node:child_process').ChildProcessByStdio<null, import('node:stream').Readable, null>} */
    let child;
    try {
      // Interactive login mode runs ~/.zprofile and ~/.zshrc (or the shell's
      // equivalents); stdin is closed so prompts in rc files read EOF instead
      // of waiting.
      child = spawn(shell, ['-ilc', DUMP], {
        cwd,
        env: { ...base, ...PROBE_ENVIRONMENT },
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      });
    } catch (error) {
      resolve(String(error));
      return;
    }

    /** @type {Buffer[]} */
    const chunks = [];
    let tail = Buffer.alloc(0);
    let markers = 0;
    let settled = false;

    const output = () => parseLoginShellOutput(Buffer.concat(chunks).toString('utf8')) ?? 'unparsed';

    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      chunks.push(chunk);
      const window = Buffer.concat([tail, chunk]);
      for (let index = window.indexOf(MARKER); index !== -1; index = window.indexOf(MARKER, index + MARKER.length)) {
        markers += 1;
      }
      tail = window.subarray(Math.max(0, window.length - MARKER.length + 1));
      // Background children started by rc files inherit stdout and can hold it
      // open long after the shell exits, so the read completes at the closing
      // delimiter rather than at `close`.
      if (markers >= 2) finish(output());
    };

    const killGroup = () => {
      if (typeof child.pid === 'number' && child.pid > 0) {
        signalProcessTree(child.pid, { signal: 'SIGKILL' });
      }
    };

    /** @param {'timeout' | 'aborted'} reason */
    const stop = (reason) => {
      finish(reason);
      killGroup();
    };

    const onAbort = () => {
      stop('aborted');
    };

    const timer = setTimeout(() => {
      stop('timeout');
    }, timeoutMs);

    /** @param {Record<string, string> | string} result */
    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // Keep draining so rc-started children that write to stdout do not fail with EPIPE.
      child.stdout.off('data', onData);
      child.stdout.resume();
      resolve(result);
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', onData);
    child.on('error', (error) => {
      finish(error.message);
    });
    child.on('close', (code, closeSignal) => {
      if (code !== 0) {
        finish(closeSignal ?? `exit ${String(code)}`);
        return;
      }
      finish(output());
    });
  });
}

/**
 * Read the user's login-shell environment once; Windows GUI launches already
 * inherit the registry environment, so `win32` returns `base` unchanged.
 * Never rejects: each failing candidate is recorded and the next one tried,
 * and `base` is returned when all fail or the read is aborted.
 * @param {NodeJS.ProcessEnv} base
 * @param {DesktopLoginShellConfig} config
 * @param {DesktopLoginShellReadOptions} [options]
 * @returns {Promise<DesktopLoginShellResult>}
 */
async function readDesktopLoginShellEnvironment(base, config, options = {}) {
  const {
    platform = process.platform,
    shells = loginShellCandidates(),
    signal,
    cwd = homedir(),
  } = options;
  if (platform === 'win32') {
    return { environment: base, failures: [] };
  }
  /** @type {DesktopLoginShellFailure[]} */
  const failures = [];
  for (const shell of shells) {
    const result = await readShell(shell, base, cwd, config.timeoutMs, signal);
    if (typeof result !== 'string') {
      return { environment: mergeLoginShellEnvironment(base, result), failures };
    }
    failures.push({ shell, reason: result });
    if (result === 'aborted') break;
  }
  return { environment: base, failures };
}

/**
 * Start the single per-session login-shell environment probe and cache the
 * resolved environment. Never rejects.
 * @param {{
 *   baseEnv?: NodeJS.ProcessEnv,
 *   config?: DesktopLoginShellConfig,
 *   options?: DesktopLoginShellReadOptions,
 *   onFailure?: (failure: DesktopLoginShellFailure) => void,
 * }} [params]
 * @returns {Promise<NodeJS.ProcessEnv>}
 */
function startLoginShellEnvironmentProbe({
  baseEnv = process.env,
  config,
  options = {},
  onFailure,
} = {}) {
  if (pendingLoginShellProbe) {
    return pendingLoginShellProbe;
  }
  /** @type {DesktopLoginShellConfig} */
  let resolvedConfig;
  if (config) {
    resolvedConfig = config;
  } else {
    try {
      resolvedConfig = resolveDesktopLoginShellConfig(baseEnv);
    } catch (error) {
      try {
        onFailure?.({ shell: TIMEOUT_ENV_VAR, reason: error instanceof Error ? error.message : String(error) });
      } catch {
        // Diagnostics must not interrupt startup.
      }
      resolvedConfig = { timeoutMs: DEFAULT_LOGIN_SHELL_TIMEOUT_MS };
    }
  }
  const run = readDesktopLoginShellEnvironment(baseEnv, resolvedConfig, options)
    .then((result) => {
      for (const failure of result.failures) {
        try {
          onFailure?.(failure);
        } catch {
          // Diagnostics must not interrupt startup.
        }
      }
      if (pendingLoginShellProbe === run) {
        cachedLoginShellEnv = result.environment;
      }
      return result.environment;
    })
    .catch(() => {
      if (pendingLoginShellProbe === run) {
        cachedLoginShellEnv = baseEnv;
      }
      return baseEnv;
    });
  pendingLoginShellProbe = run;
  return run;
}

/**
 * Await the startup login-shell probe if one is active; otherwise return the
 * cached environment or `fallback`.
 * @param {NodeJS.ProcessEnv} [fallback]
 * @returns {Promise<NodeJS.ProcessEnv>}
 */
async function awaitLoginShellEnvironment(fallback = process.env) {
  if (cachedLoginShellEnv) {
    return cachedLoginShellEnv;
  }
  if (pendingLoginShellProbe) {
    return pendingLoginShellProbe;
  }
  return fallback;
}

/**
 * Synchronously return the cached merged login-shell environment if resolved,
 * or `fallback` (`process.env`) otherwise.
 * @param {NodeJS.ProcessEnv} [fallback]
 * @returns {NodeJS.ProcessEnv}
 */
function getCachedLoginShellEnvironment(fallback = process.env) {
  return cachedLoginShellEnv || fallback;
}

/**
 * Override the cached login-shell environment (intended for tests).
 * @param {NodeJS.ProcessEnv | null} env
 */
function setCachedLoginShellEnvironment(env) {
  cachedLoginShellEnv = env || null;
}

/** Clear the cached login-shell environment and any in-flight probe (intended for tests). */
function resetLoginShellEnvironmentCache() {
  cachedLoginShellEnv = null;
  pendingLoginShellProbe = null;
}

module.exports = {
  DEFAULT_LOGIN_SHELL_TIMEOUT_MS,
  resolveDesktopLoginShellConfig,
  loginShellCandidates,
  parseLoginShellOutput,
  mergeLoginShellEnvironment,
  readDesktopLoginShellEnvironment,
  startLoginShellEnvironmentProbe,
  awaitLoginShellEnvironment,
  getCachedLoginShellEnvironment,
  setCachedLoginShellEnvironment,
  resetLoginShellEnvironmentCache,
};
