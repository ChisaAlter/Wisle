/**
 * Shared shell-injection-free verification command parser, validator, clean child env
 * builder, and bounded subprocess runner for Wisle desktop plugins (`dsh-project`, `dsh-whale`).
 *
 * Security invariants:
 * - Parses command strings into direct `argv` without invoking a shell (`shell: false`).
 * - Rejects shell metacharacters, command chaining, redirection, command substitution,
 *   unclosed quotes, control characters, path traversal in executable, and shell interpreters.
 * - Executes child processes under a strict allowlisted + secret-scrubbed environment.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_VERIFY_CMD_LENGTH = 2_000;
export const MAX_VERIFY_ARGS = 64;
export const VERIFY_DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_CAPTURE_BYTES = 64 * 1024;
export const EVIDENCE_TAIL_CHARS = 1_600;

export const FORBIDDEN_VERIFY_SHELL_EXECUTABLES = Object.freeze(new Set([
  'sh', 'bash', 'zsh', 'dash', 'ash', 'fish', 'ksh', 'csh', 'tcsh',
  'cmd', 'cmd.exe', 'command.com',
  'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'wsl', 'wsl.exe',
  'wscript', 'wscript.exe', 'cscript', 'cscript.exe', 'mshta', 'mshta.exe',
]));

const UNQUOTED_SHELL_META_RE = /[;&|`$()<>~!*?{}\r\n]/u;
const DOUBLE_QUOTED_EXPANSION_RE = /[`]|\$\(|\$\{/u;

// Alignment note (K1): replace with canonical `buildCleanChildEnv` once K1 exports it from `dsh-shared`.
export const VERIFY_ENV_ALLOWLIST = Object.freeze(new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TMPDIR', 'TMP', 'TEMP',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'CI',
  'NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'NPM_CONFIG_CACHE', 'NPM_CONFIG_PREFIX', 'PNPM_HOME',
  'GOPATH', 'GOROOT', 'CARGO_HOME', 'RUSTUP_HOME',
  'PYTHONPATH', 'VIRTUAL_ENV', 'JAVA_HOME', 'DOTNET_ROOT',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
]));

const SENSITIVE_ENV_KEY_RE = /KEY|PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIAL|AUTH|COOKIE|PRIVATE/i;
const BLOCKED_ENV_PREFIXES = Object.freeze([
  'DSH_', 'WISLE_', 'OPENAI_', 'ANTHROPIC_', 'DEEPSEEK_', 'AWS_', 'GITHUB_', 'GH_',
]);

/**
 * @param {string} key
 * @returns {boolean}
 */
function isBlockedEnvKey(key) {
  const upper = String(key || '').toUpperCase();
  if (!upper) return true;
  if (SENSITIVE_ENV_KEY_RE.test(upper)) return true;
  return BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * @param {Iterable<string> | undefined} allowKeys
 * @returns {Set<string>}
 */
function normalizeAllowKeys(allowKeys) {
  const extraAllowed = new Set();
  if (!allowKeys) return extraAllowed;
  for (const key of allowKeys) {
    const upper = String(key || '').trim().toUpperCase();
    if (upper) extraAllowed.add(upper);
  }
  return extraAllowed;
}

/**
 * @param {Record<string, string>} env
 * @param {Readonly<Record<string, string | undefined>> | undefined} baseEnv
 * @param {Set<string>} extraAllowed
 */
function copyAllowedBaseEnv(env, baseEnv, extraAllowed) {
  if (!baseEnv || typeof baseEnv !== 'object') return;
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue;
    const upper = key.toUpperCase();
    if (!VERIFY_ENV_ALLOWLIST.has(upper) && !extraAllowed.has(upper)) continue;
    if (isBlockedEnvKey(key) && !extraAllowed.has(upper)) continue;
    env[key] = value;
  }
}

/**
 * @param {Record<string, string>} env
 * @param {Readonly<Record<string, string | undefined>> | undefined} overrides
 * @param {Set<string>} extraAllowed
 */
function applyCleanOverrides(env, overrides, extraAllowed) {
  if (!overrides || typeof overrides !== 'object') return;
  for (const [key, value] of Object.entries(overrides)) {
    const upper = key.toUpperCase();
    if (value === undefined) {
      delete env[key];
      continue;
    }
    if (typeof value !== 'string') continue;
    if (isBlockedEnvKey(key) && !extraAllowed.has(upper)) continue;
    env[key] = value;
  }
}

/**
 * Construct an allowlisted, secret-scrubbed environment for verification subprocesses.
 * Alignment note (K1): delegate to canonical `buildCleanChildEnv` once K1 exports it from `dsh-shared`.
 *
 * @param {Readonly<Record<string, string | undefined>>} [baseEnv]
 * @param {Readonly<Record<string, string | undefined>>} [overrides]
 * @param {{ allowKeys?: Iterable<string> }} [options]
 * @returns {Record<string, string>}
 */
export function buildVerifyChildEnv(baseEnv = process.env, overrides = undefined, options = {}) {
  const extraAllowed = normalizeAllowKeys(options?.allowKeys);
  /** @type {Record<string, string>} */
  const env = {};
  copyAllowedBaseEnv(env, baseEnv, extraAllowed);
  applyCleanOverrides(env, overrides, extraAllowed);
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/**
 * @param {string} cmd
 * @returns {{ ok: true, tokens: string[] } | { ok: false, error: string }}
 */
function scanVerifyCommandTokens(cmd) {
  /** @type {string[]} */
  const tokens = [];
  let current = '';
  let hasToken = false;
  /** @type {'' | "'" | '"'} */
  let quote = '';

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
        current += cmd[i + 1];
        i += 1;
      } else if (ch === '"') {
        quote = '';
      } else {
        const pair = ch === '$' ? `${ch}${cmd[i + 1] ?? ''}` : ch;
        if (DOUBLE_QUOTED_EXPANSION_RE.test(pair)) {
          return {
            ok: false,
            error: `Verification command contains forbidden shell expansion "${pair}" inside double quotes.`,
          };
        }
        current += ch;
      }
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (UNQUOTED_SHELL_META_RE.test(ch)) {
      return {
        ok: false,
        error: `Verification command contains forbidden shell operator "${ch}". Use a single direct executable command without shell chaining or redirection.`,
      };
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== '') return { ok: false, error: 'Verification command has an unclosed quote.' };
  if (hasToken) tokens.push(current);
  return { ok: true, tokens };
}

/**
 * @param {string} executable
 * @returns {string}
 */
function validateExecutable(executable) {
  if (!executable) return 'Verification command executable is missing.';
  const segments = executable.split(/[\\/]+/);
  if (segments.some((part) => part === '..')) {
    return `Verification command executable "${executable}" must not contain path traversal ("..").`;
  }
  const exeBase = path.basename(executable).toLowerCase();
  const bareBase = exeBase.replace(/\.(?:exe|cmd|bat|com)$/u, '');
  if (FORBIDDEN_VERIFY_SHELL_EXECUTABLES.has(exeBase) || FORBIDDEN_VERIFY_SHELL_EXECUTABLES.has(bareBase)) {
    return `Direct shell interpreter "${exeBase}" is not allowed as verifyCmd.`;
  }
  return '';
}

/**
 * Parse and validate `verifyCmd` (command string or pre-split argv array) into direct
 * `{ file, args, argv }` without shell metacharacter injection.
 *
 * @param {string | string[]} verifyCmd
 * @returns {{ ok: true, file: string, args: string[], argv: string[] } | { ok: false, error: string }}
 */
export function parseAndValidateVerifyCommand(verifyCmd) {
  /** @type {string[]} */
  let tokens;
  if (Array.isArray(verifyCmd)) {
    if (verifyCmd.length === 0) return { ok: false, error: 'Verification command cannot be empty.' };
    if (verifyCmd.length > MAX_VERIFY_ARGS + 1) {
      return { ok: false, error: `Verification command exceeds ${MAX_VERIFY_ARGS} arguments.` };
    }
    tokens = [];
    let totalLen = 0;
    for (const rawPart of verifyCmd) {
      if (typeof rawPart !== 'string') {
        return { ok: false, error: 'Every argument in verifyCmd must be a string.' };
      }
      if (/[\0\r\n]/u.test(rawPart)) {
        return { ok: false, error: 'Verification command must not contain control or newline characters.' };
      }
      totalLen += rawPart.length + 1;
      tokens.push(rawPart);
    }
    if (totalLen > MAX_VERIFY_CMD_LENGTH) {
      return { ok: false, error: `Verification command exceeds ${MAX_VERIFY_CMD_LENGTH} characters.` };
    }
  } else {
    const cmd = typeof verifyCmd === 'string' ? verifyCmd.trim() : '';
    if (!cmd) return { ok: false, error: 'Verification command cannot be empty.' };
    if (cmd.length > MAX_VERIFY_CMD_LENGTH) {
      return { ok: false, error: `Verification command exceeds ${MAX_VERIFY_CMD_LENGTH} characters.` };
    }
    if (/[\0\r\n]/u.test(cmd)) {
      return { ok: false, error: 'Verification command must not contain control or newline characters.' };
    }
    const scanned = scanVerifyCommandTokens(cmd);
    if (!scanned.ok) return { ok: false, error: scanned.error };
    tokens = scanned.tokens;
  }

  if (tokens.length === 0 || !tokens[0]) {
    return { ok: false, error: 'Verification command executable is missing.' };
  }
  if (tokens.length > MAX_VERIFY_ARGS + 1) {
    return { ok: false, error: `Verification command exceeds ${MAX_VERIFY_ARGS} arguments.` };
  }
  const exeError = validateExecutable(tokens[0]);
  if (exeError) return { ok: false, error: exeError };

  const file = tokens[0];
  const args = tokens.slice(1);
  return { ok: true, file, args, argv: [file, ...args] };
}

/**
 * Resolve bare `npm` / `npx` on Windows to `node <npm-cli.js>` so `shell: false`
 * executes without `cmd.exe` or Node 24's `.cmd` EINVAL rejection.
 * @param {string} file
 * @param {string[]} args
 * @returns {{ file: string, args: string[] }}
 */
function resolveSpawnTarget(file, args) {
  if (process.platform !== 'win32') return { file, args };
  const lower = file.toLowerCase();
  if (lower !== 'npm' && lower !== 'npx') return { file, args };
  const scriptName = lower === 'npm' ? 'npm-cli.js' : 'npx-cli.js';
  const candidate = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', scriptName);
  if (fs.existsSync(candidate)) {
    return { file: process.execPath, args: [candidate, ...args] };
  }
  return { file, args };
}

/**
 * @param {string[]} chunks
 * @param {Buffer | string} chunk
 * @param {{ bytes: number }} state
 */
function pushCappedChunk(chunks, chunk, state) {
  if (state.bytes >= MAX_CAPTURE_BYTES) return;
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
  const remaining = MAX_CAPTURE_BYTES - state.bytes;
  const slice = Buffer.byteLength(text, 'utf8') > remaining
    ? text.slice(0, remaining)
    : text;
  chunks.push(slice);
  state.bytes += Buffer.byteLength(slice, 'utf8');
}

/**
 * @param {any} custom
 * @param {number} startedAt
 * @param {string} file
 * @param {string[]} args
 */
function normalizeCustomVerify(custom, startedAt, file, args) {
  const stdout = String(custom?.stdout ?? '');
  const stderr = String(custom?.stderr ?? '');
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
  const exitCode = Number.isInteger(custom?.exitCode) ? custom.exitCode : (custom?.ok ? 0 : 1);
  return {
    ok: Boolean(custom?.ok),
    exitCode,
    stdout,
    stderr,
    tail: typeof custom?.tail === 'string' ? custom.tail : combined.slice(-EVIDENCE_TAIL_CHARS),
    timedOut: Boolean(custom?.timedOut),
    durationMs: Number.isFinite(custom?.durationMs) ? custom.durationMs : Date.now() - startedAt,
    file,
    args,
  };
}

/**
 * Execute an empirical verification command directly (`shell: false`) inside `cwd`
 * under a clean allowlisted environment, with timeout and capped output.
 *
 * @param {string | string[]} verifyCmd
 * @param {{
 *   cwd: string,
 *   timeoutMs?: number,
 *   baseEnv?: Readonly<Record<string, string | undefined>>,
 *   env?: Readonly<Record<string, string | undefined>>,
 *   allowKeys?: Iterable<string>,
 *   execCommand?: (cmd: string, opts: { cwd: string, timeoutMs: number, file: string, args: string[], env: Record<string, string> }) => Promise<any>,
 * }} options
 */
export async function runVerifyCommand(verifyCmd, options) {
  const parsed = parseAndValidateVerifyCommand(verifyCmd);
  if (!parsed.ok) {
    throw Object.assign(new Error(parsed.error || 'Invalid verification command.'), { code: 'invalid_verify_command' });
  }
  const rawCwd = String(options?.cwd ?? '').trim();
  if (!rawCwd) {
    throw Object.assign(new Error('Verification cwd is required.'), { code: 'invalid_verify_cwd' });
  }
  const cwd = path.resolve(rawCwd);
  const timeoutMs = Math.max(1_000, Number(options?.timeoutMs) || VERIFY_DEFAULT_TIMEOUT_MS);
  const env = buildVerifyChildEnv(options?.baseEnv ?? process.env, options?.env, { allowKeys: options?.allowKeys });
  const startedAt = Date.now();
  const cmdDisplay = Array.isArray(verifyCmd) ? verifyCmd.join(' ') : String(verifyCmd).trim();

  if (typeof options?.execCommand === 'function') {
    const custom = await options.execCommand(cmdDisplay, {
      cwd,
      timeoutMs,
      file: parsed.file,
      args: parsed.args,
      env,
    });
    return normalizeCustomVerify(custom, startedAt, parsed.file, parsed.args);
  }

  const target = resolveSpawnTarget(parsed.file, parsed.args);
  return new Promise((resolve) => {
    const child = spawn(target.file, target.args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    /** @type {string[]} */
    const outChunks = [];
    /** @type {string[]} */
    const errChunks = [];
    const outState = { bytes: 0 };
    const errState = { bytes: 0 };
    let timedOut = false;
    let settled = false;

    /** @param {number | null} exitCode @param {unknown} [spawnError] */
    const finish = (exitCode, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = outChunks.join('');
      const errRaw = errChunks.join('');
      const stderr = spawnError
        ? `${errRaw}\n${String(/** @type {any} */ (spawnError)?.message ?? spawnError)}`.trim()
        : errRaw;
      const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
      resolve({
        ok: !timedOut && !spawnError && exitCode === 0,
        exitCode: Number.isInteger(exitCode) ? exitCode : 1,
        stdout,
        stderr,
        tail: combined.slice(-EVIDENCE_TAIL_CHARS),
        timedOut,
        durationMs: Date.now() - startedAt,
        file: parsed.file,
        args: parsed.args,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* Best-effort kill on verify timeout. */ }
      finish(124);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => pushCappedChunk(outChunks, chunk, outState));
    child.stderr?.on('data', (chunk) => pushCappedChunk(errChunks, chunk, errState));
    child.on('error', (err) => finish(1, err));
    child.on('close', (code) => finish(code ?? 1));
  });
}
