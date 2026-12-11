'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { scrubBuildChildEnv } = require('../../shared/child-spawn-env');
const { killProcessTree, spawnTreeOptions } = require('../../shared/process-tree');
const { createCloudError, errorMessageOf, normalizeNonEmptyId } = require('./crypto-envelope');

const MAX_BUILD_OUTPUT_BYTES = 512 * 1024;
const BUILD_COMMAND_TIMEOUT_MS = 120_000;
const SHELL_META_RE = /[;|&`$\r\n<>\0]/;

const ALLOWED_BUILD_EXECUTABLES = new Set([
  'npm',
  'pnpm',
  'yarn',
  'cargo',
  'go',
  'dotnet',
  'mvn',
  'gradle',
  'make',
  'cmake',
  'pytest',
]);

const PACKAGE_MANAGER_EXECUTABLES = new Set(['npm', 'pnpm', 'yarn']);
const FORBIDDEN_PACKAGE_MANAGER_SUBCOMMANDS = new Set(['exec', 'x', 'dlx', 'explore', 'node', 'eval']);

/**
 * Tokenize a shell-free command string, rejecting unmatched quotes.
 * @param {string} trimmed
 * @returns {string[]}
 */
function tokenizeBuildCommand(trimmed) {
  /** @type {string[]} */
  const tokens = [];
  const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    if (match[3] !== undefined && (match[3].includes('"') || match[3].includes("'"))) {
      throw createCloudError('VALIDATION_ERROR', 'runBuildCommand contains unmatched quotes');
    }
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

/**
 * Normalize and validate the bare build-tool executable against the allowlist.
 * Rejects paths, drive prefixes, `.bat`/`.cmd` shell wrappers, and non-allowlisted binaries.
 * @param {string} command
 * @returns {string}
 */
function validateBuildExecutable(command) {
  if (
    !command
    || command === '.'
    || command === '..'
    || command.includes('/')
    || command.includes('\\')
    || command.includes(':')
  ) {
    throw createCloudError('VALIDATION_ERROR', `Path or non-bare binary is forbidden in runBuildCommand: ${command}`);
  }
  const lower = command.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    throw createCloudError('VALIDATION_ERROR', `Shell script wrapper is forbidden in runBuildCommand: ${command}`);
  }
  const normalizedExe = lower.endsWith('.exe') ? lower.slice(0, -4) : lower;
  if (!ALLOWED_BUILD_EXECUTABLES.has(normalizedExe)) {
    throw createCloudError('VALIDATION_ERROR', `Executable is not in runBuildCommand allowlist: ${command}`);
  }
  return normalizedExe;
}

/**
 * Reject inline-eval and arbitrary-exec flags/subcommands for allowlisted build tools.
 * @param {string} normalizedExe
 * @param {string[]} args
 */
function assertSafeBuildArgs(normalizedExe, args) {
  let seenFirstSubcommand = false;
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (lower === '--eval' || lower.startsWith('--eval=')) {
      throw createCloudError('VALIDATION_ERROR', `Inline eval flag is forbidden in runBuildCommand: ${arg}`);
    }
    if (PACKAGE_MANAGER_EXECUTABLES.has(normalizedExe)) {
      if (lower === '-e' || lower.startsWith('-e=') || lower === '--script-shell' || lower.startsWith('--script-shell=')) {
        throw createCloudError('VALIDATION_ERROR', `Unsafe package manager flag is forbidden in runBuildCommand: ${arg}`);
      }
      if (!seenFirstSubcommand && !arg.startsWith('-')) {
        seenFirstSubcommand = true;
        if (FORBIDDEN_PACKAGE_MANAGER_SUBCOMMANDS.has(lower)) {
          throw createCloudError('VALIDATION_ERROR', `Subcommand is forbidden in runBuildCommand: ${normalizedExe} ${arg}`);
        }
      }
    } else if (normalizedExe === 'make' && arg === '-E') {
      throw createCloudError('VALIDATION_ERROR', 'Inline eval flag is forbidden in make runBuildCommand: -E');
    } else if (normalizedExe === 'go' && (lower === '-exec' || lower.startsWith('-exec='))) {
      throw createCloudError('VALIDATION_ERROR', `Arbitrary exec flag is forbidden in go runBuildCommand: ${arg}`);
    } else if (normalizedExe === 'cmake' && (arg === '-P' || arg === '-E')) {
      throw createCloudError('VALIDATION_ERROR', `Script/command mode flag is forbidden in cmake runBuildCommand: ${arg}`);
    }
  }
}

/**
 * Parse a simple whitespace-tokenized local build command (no shell operators)
 * into an allowlisted executable + argv array so `runBuildCommand` runs safely
 * with `shell: false`.
 * @param {string} rawCommand
 * @returns {{ command: string, args: string[] }}
 */
function parseSafeBuildCommand(rawCommand) {
  const trimmed = normalizeNonEmptyId(rawCommand, 'runBuildCommand', 1024);
  if (SHELL_META_RE.test(trimmed)) {
    throw createCloudError('VALIDATION_ERROR', 'runBuildCommand forbids shell chaining characters');
  }
  const tokens = tokenizeBuildCommand(trimmed);
  if (tokens.length === 0) {
    throw createCloudError('VALIDATION_ERROR', 'runBuildCommand is empty');
  }
  const [command, ...args] = tokens;
  const normalizedExe = validateBuildExecutable(command);
  assertSafeBuildArgs(normalizedExe, args);
  return { command, args };
}

/**
 * On Windows, resolve bare `npm` directly to `npm-cli.js` via `process.execPath`
 * so execution never falls back to `cmd.exe` / `.cmd` wrappers.
 * @param {{ command: string, args: string[] }} spec
 * @returns {{ command: string, args: string[] }}
 */
function resolveBuildSpawnTarget(spec) {
  const lower = spec.command.toLowerCase();
  const normalizedExe = lower.endsWith('.exe') ? lower.slice(0, -4) : lower;
  if (process.platform === 'win32' && normalizedExe === 'npm') {
    const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (fs.existsSync(npmCli)) {
      return { command: process.execPath, args: [npmCli, ...spec.args] };
    }
  }
  return spec;
}

/**
 * Run a bounded local build command inside an authorized repository directory
 * with `shell: false` and a scrubbed child environment.
 * @param {string} cwd
 * @param {string} rawCommand
 * @param {{ envOptions?: { extras?: string[], baseEnv?: NodeJS.ProcessEnv, userDataDir?: string, appVersion?: string, compileCacheDir?: string } }} [options]
 * @returns {Promise<{ exitCode: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>}
 */
async function runLocalBuildCommand(cwd, rawCommand, options = {}) {
  const spec = parseSafeBuildCommand(rawCommand);
  const target = resolveBuildSpawnTarget(spec);
  const env = scrubBuildChildEnv(options.envOptions);
  return await new Promise((resolve, reject) => {
    const child = spawn(target.command, target.args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      ...spawnTreeOptions(),
    });
    const pid = typeof child.pid === 'number' ? child.pid : null;
    /** @type {Buffer[]} */
    const out = [];
    /** @type {Buffer[]} */
    const err = [];
    let total = 0;

    const timer = setTimeout(() => {
      if (pid !== null) void killProcessTree(pid, { graceMs: 500 });
    }, BUILD_COMMAND_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    /** @param {Buffer[]} list @param {Buffer} chunk */
    const collect = (list, chunk) => {
      if (total >= MAX_BUILD_OUTPUT_BYTES) return;
      const slice = chunk.length > MAX_BUILD_OUTPUT_BYTES - total
        ? chunk.subarray(0, MAX_BUILD_OUTPUT_BYTES - total)
        : chunk;
      total += slice.length;
      list.push(slice);
    };
    if (child.stdout) child.stdout.on('data', (c) => collect(out, Buffer.from(c)));
    if (child.stderr) child.stderr.on('data', (c) => collect(err, Buffer.from(c)));

    child.once('error', (error) => {
      clearTimeout(timer);
      reject(createCloudError('BUILD_COMMAND_FAILED', errorMessageOf(error)));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

module.exports = {
  parseSafeBuildCommand,
  runLocalBuildCommand,
};
