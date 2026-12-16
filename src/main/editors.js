const fs = require('node:fs');
const path = require('node:path');
const { spawn: nodeSpawn } = require('node:child_process');
const { pathKeys } = require('../shared/env-path');
const { createCachedWorkspaceAuthority } = require('./workspace-authority');
const { evaluateOpenPathPolicy } = require('./open-path-policy');

const DEFAULT_WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';
const EDITOR_PROBE_CONCURRENCY = 8;
const EDITOR_LIST_CACHE_TTL_MS = 30_000;
const EDITOR_LIST_CACHE_MAX_ENTRIES = 16;

/** @type {Map<string, { expiresAt: number, editors: { id: string, label: string }[] }>} */
const editorListCache = new Map();
/** @type {Map<string, Promise<{ id: string, label: string }[]>>} */
const editorListInFlight = new Map();

const EDITORS = [
  { id: 'cursor', label: 'Cursor', commands: ['cursor'], launchStyle: 'goto' },
  { id: 'trae', label: 'Trae', commands: ['trae'], launchStyle: 'goto' },
  { id: 'kiro', label: 'Kiro', commands: ['kiro'], baseArgs: ['ide'], launchStyle: 'goto' },
  { id: 'vscode', label: 'VS Code', commands: ['code'], launchStyle: 'goto' },
  {
    id: 'vscode-insiders',
    label: 'VS Code Insiders',
    commands: ['code-insiders'],
    launchStyle: 'goto',
  },
  { id: 'vscodium', label: 'VSCodium', commands: ['codium'], launchStyle: 'goto' },
  { id: 'zed', label: 'Zed', commands: ['zed', 'zeditor'], launchStyle: 'direct-path' },
  { id: 'antigravity', label: 'Antigravity', commands: ['agy'], launchStyle: 'goto' },
  { id: 'idea', label: 'IntelliJ IDEA', commands: ['idea'], launchStyle: 'line-column' },
  { id: 'aqua', label: 'Aqua', commands: ['aqua'], launchStyle: 'line-column' },
  { id: 'clion', label: 'CLion', commands: ['clion'], launchStyle: 'line-column' },
  { id: 'datagrip', label: 'DataGrip', commands: ['datagrip'], launchStyle: 'line-column' },
  { id: 'dataspell', label: 'DataSpell', commands: ['dataspell'], launchStyle: 'line-column' },
  { id: 'goland', label: 'GoLand', commands: ['goland'], launchStyle: 'line-column' },
  { id: 'phpstorm', label: 'PhpStorm', commands: ['phpstorm'], launchStyle: 'line-column' },
  { id: 'pycharm', label: 'PyCharm', commands: ['pycharm'], launchStyle: 'line-column' },
  { id: 'rider', label: 'Rider', commands: ['rider'], launchStyle: 'line-column' },
  { id: 'rubymine', label: 'RubyMine', commands: ['rubymine'], launchStyle: 'line-column' },
  { id: 'rustrover', label: 'RustRover', commands: ['rustrover'], launchStyle: 'line-column' },
  { id: 'webstorm', label: 'WebStorm', commands: ['webstorm'], launchStyle: 'line-column' },
  { id: 'file-manager', label: 'File Manager', commands: null, launchStyle: 'direct-path' },
];

const authorityCache = createCachedWorkspaceAuthority({ allowScratchCwd: true, allowBotHomes: true });

/** Test seam: pin the trust root (node:test runs outside Electron). */
function setWorkspaceAuthority(authority) {
  authorityCache.set(authority);
}

function authority() {
  return authorityCache.get();
}

function resolveInside(cwd, relativePath) {
  return authority().resolveInside(cwd, relativePath);
}

function fail(message) {
  return { ok: false, message };
}

function pickWindowsCommandPath(/** @type {unknown} */ stdout, /** @type {string} */ fallback) {
  const candidates = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (candidates.length === 0) return fallback;
  const preferred = candidates.find((item) => /\.(exe|com)$/i.test(item))
    ?? candidates.find((item) => /\.(cmd|bat)$/i.test(item));
  return preferred ?? candidates[0];
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function readEnvPathValue(env) {
  const keys = pathKeys(env);
  if (keys.length === 0) return '';
  const value = env[keys[0]];
  return typeof value === 'string' ? value : '';
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function readEnvPathExtValue(env) {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATHEXT');
  const raw = key ? env[key] : '';
  return typeof raw === 'string' && raw.trim() ? raw : DEFAULT_WINDOWS_PATHEXT;
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} platform
 * @returns {string[]}
 */
function splitPathDirs(env, platform) {
  const raw = readEnvPathValue(env);
  if (!raw) return [];
  const delim = platform === 'win32' ? ';' : ':';
  /** @type {string[]} */
  const dirs = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const part of raw.split(delim)) {
    const cleaned = platform === 'win32' ? part.trim().replace(/^"+|"+$/g, '') : part;
    if (!cleaned) continue;
    const dedupeKey = platform === 'win32' ? cleaned.toLowerCase() : cleaned;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    dirs.push(cleaned);
  }
  return dirs;
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
function parseWindowsPathExts(env) {
  const raw = readEnvPathExtValue(env);
  /** @type {string[]} */
  const exts = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const normalized = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    const lower = normalized.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    exts.push(normalized);
  }
  return exts;
}

/**
 * @param {string} dir
 * @param {string} name
 * @returns {string}
 */
function joinCandidatePath(dir, name) {
  return dir.includes('\\') && !dir.includes('/') ? path.win32.join(dir, name) : path.join(dir, name);
}

/**
 * @param {{ stat: Function, access?: Function }} fsPromises
 * @param {string} candidate
 * @returns {Promise<boolean>}
 */
async function isRegularFile(fsPromises, candidate) {
  try {
    const st = await fsPromises.stat(candidate);
    return Boolean(st && typeof st.isFile === 'function' && st.isFile());
  } catch {
    return false;
  }
}

/**
 * @param {{ stat: Function, access: Function }} fsPromises
 * @param {string} candidate
 * @returns {Promise<boolean>}
 */
async function isExecutableFile(fsPromises, candidate) {
  if (!(await isRegularFile(fsPromises, candidate))) return false;
  try {
    await fsPromises.access(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} command
 * @param {string[]} pathDirs
 * @param {string[]} pathExts
 * @param {{ stat: Function }} fsPromises
 * @returns {Promise<string | null>}
 */
async function resolveWindowsCommandInProcess(command, pathDirs, pathExts, fsPromises) {
  /** @type {string | null} */
  let firstBatch = null;
  /** @type {string | null} */
  let firstOther = null;
  for (const dir of pathDirs) {
    const names = [command, ...pathExts.map((ext) => `${command}${ext}`)];
    const candidates = names.map((name) => joinCandidatePath(dir, name));
    const hits = await Promise.all(candidates.map((candidate) => isRegularFile(fsPromises, candidate)));
    for (let i = 0; i < candidates.length; i += 1) {
      if (!hits[i]) continue;
      const found = candidates[i];
      if (/\.(exe|com)$/i.test(found)) return found;
      if (!firstBatch && /\.(cmd|bat)$/i.test(found)) firstBatch = found;
      else if (!firstOther) firstOther = found;
    }
  }
  return firstBatch ?? firstOther;
}

/**
 * @param {string} command
 * @param {string[]} pathDirs
 * @param {{ stat: Function, access: Function }} fsPromises
 * @returns {Promise<string | null>}
 */
async function resolvePosixCommandInProcess(command, pathDirs, fsPromises) {
  for (const dir of pathDirs) {
    const candidate = joinCandidatePath(dir, command);
    if (await isExecutableFile(fsPromises, candidate)) return command;
  }
  return null;
}

/**
 * @param {string} command
 * @param {{ execFile?: Function, fs?: { stat: Function, access: Function }, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv }} [deps]
 * @returns {Promise<string | null>}
 */
function resolveCommandOnPath(command, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  if (typeof deps.execFile === 'function') {
    const execFile = deps.execFile;
    return new Promise((resolve) => {
      const file = platform === 'win32' ? 'where.exe' : '/bin/sh';
      const args = platform === 'win32' ? [command] : ['-c', `command -v ${JSON.stringify(command)}`];
      execFile(file, args, { env, windowsHide: true }, (/** @type {unknown} */ error, /** @type {unknown} */ stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(platform === 'win32' ? pickWindowsCommandPath(stdout, command) : command);
      });
    });
  }
  const pathDirs = splitPathDirs(env, platform);
  if (pathDirs.length === 0) return Promise.resolve(null);
  const fsPromises = deps.fs ?? fs.promises;
  if (platform === 'win32') {
    return resolveWindowsCommandInProcess(command, pathDirs, parseWindowsPathExts(env), fsPromises);
  }
  return resolvePosixCommandInProcess(command, pathDirs, fsPromises);
}

function commandOnPath(command, deps = {}) {
  return resolveCommandOnPath(command, deps).then((resolved) => Boolean(resolved));
}

async function firstAvailableCommand(commands, deps) {
  for (const command of commands) {
    const resolved = await resolveCommandOnPath(command, deps);
    if (resolved) return resolved;
  }
  return null;
}

function resolveEditorArgs(editor, absolutePath, line, column) {
  const baseArgs = editor.baseArgs ? [...editor.baseArgs] : [];
  const hasLine = typeof line === 'number';
  switch (editor.launchStyle) {
    case 'direct-path':
      return [...baseArgs, absolutePath];
    case 'goto':
      if (hasLine) {
        const col = typeof column === 'number' ? column : 1;
        return [...baseArgs, '--goto', `${absolutePath}:${line}:${col}`];
      }
      return [...baseArgs, absolutePath];
    case 'line-column': {
      if (!hasLine) return [...baseArgs, absolutePath];
      const columnArgs = typeof column === 'number' ? ['--column', String(column)] : [];
      return [...baseArgs, '--line', String(line), ...columnArgs, absolutePath];
    }
    default:
      return [...baseArgs, absolutePath];
  }
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * @param {{ execFile?: Function, fs?: { stat: Function, access: Function }, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, now?: () => number, useCache?: boolean }} deps
 * @returns {string | null}
 */
function editorCacheKey(deps) {
  if (typeof deps.execFile === 'function') return null;
  if (deps.useCache === false) return null;
  if (deps.fs && deps.useCache !== true) return null;
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const pathVal = readEnvPathValue(env);
  const pathExtVal = platform === 'win32' ? readEnvPathExtValue(env) : '';
  return `${platform}\0${pathVal}\0${pathExtVal}`;
}

/**
 * @param {{ id: string, label: string }[]} editors
 * @returns {{ id: string, label: string }[]}
 */
function cloneEditorList(editors) {
  return editors.map((item) => ({ id: item.id, label: item.label }));
}

/**
 * @param {{ execFile?: Function, fs?: { stat: Function, access: Function }, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv }} deps
 * @returns {Promise<{ id: string, label: string }[]>}
 */
async function probeAvailableEditors(deps) {
  const targets = EDITORS.filter((editor) => editor.commands !== null);
  const matches = await mapWithConcurrency(targets, EDITOR_PROBE_CONCURRENCY, async (editor) => {
    const command = await firstAvailableCommand(editor.commands, deps);
    return command ? { id: editor.id, label: editor.label } : null;
  });
  /** @type {{ id: string, label: string }[]} */
  const available = [];
  for (const item of matches) {
    if (item) available.push(item);
  }
  return available;
}

/**
 * Editors whose commands exist on PATH. File Manager (`commands: null`) is skipped.
 * @param {{ execFile?: Function, fs?: { stat: Function, access: Function }, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, now?: () => number, useCache?: boolean }} [deps]
 * @returns {Promise<{ id: string, label: string }[]>}
 */
async function listAvailableEditors(deps = {}) {
  const cacheKey = editorCacheKey(deps);
  if (!cacheKey) {
    return probeAvailableEditors(deps);
  }
  const nowFn = typeof deps.now === 'function' ? deps.now : Date.now;
  const cached = editorListCache.get(cacheKey);
  if (cached && cached.expiresAt > nowFn()) {
    return cloneEditorList(cached.editors);
  }
  let pending = editorListInFlight.get(cacheKey);
  if (!pending) {
    pending = probeAvailableEditors(deps)
      .then((editors) => {
        if (editorListCache.size >= EDITOR_LIST_CACHE_MAX_ENTRIES && !editorListCache.has(cacheKey)) {
          const oldestKey = editorListCache.keys().next().value;
          if (oldestKey !== undefined) editorListCache.delete(oldestKey);
        }
        editorListCache.set(cacheKey, {
          expiresAt: nowFn() + EDITOR_LIST_CACHE_TTL_MS,
          editors,
        });
        return editors;
      })
      .finally(() => {
        if (editorListInFlight.get(cacheKey) === pending) {
          editorListInFlight.delete(cacheKey);
        }
      });
    editorListInFlight.set(cacheKey, pending);
  }
  return cloneEditorList(await pending);
}

function buildEditorSpawnSpec(/** @type {string} */ command, /** @type {string[]} */ args, /** @type {{ platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv }} */ deps = {}) {
  const platform = deps.platform ?? process.platform;
  const baseEnv = deps.env ?? process.env;
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    if (/["\r\n\0]/.test(command) || args.some((value) => /["\r\n\0]/.test(String(value)))) {
      throw new Error('Unsafe characters in Windows batch editor arguments.');
    }
    const batchEnv = /** @type {Record<string, string | undefined>} */ ({ ...baseEnv, DSHD_EDITOR_CMD: command });
    const tokens = args.map((/** @type {string} */ value, /** @type {number} */ index) => {
      const key = `DSHD_EDITOR_ARG_${index}`;
      batchEnv[key] = String(value);
      return `"%${key}%"`;
    });
    const cmdLine = [`"%DSHD_EDITOR_CMD%"`, ...tokens].join(' ');
    return {
      command: baseEnv.ComSpec || process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      options: {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: batchEnv,
      },
    };
  }
  return {
    command,
    args,
    options: {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      ...(deps.env ? { env: deps.env } : {}),
    },
  };
}

/**
 * Launch a workspace file in a probed editor.
 * @param {{ editor: string, cwd: string, relativePath: string, line?: number, column?: number }} input
 * @param {{ spawn?: Function, execFile?: Function, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, onSpawnError?: (error: Error) => void }} [deps]
 */
async function openInEditor(input = {}, deps = {}) {
  const def = EDITORS.find((item) => item.id === input.editor);
  if (!def) return fail(`Unknown editor: ${input.editor}`);
  if (!def.commands) return fail(`Unsupported editor: ${input.editor}`);
  const target = resolveInside(input.cwd, input.relativePath);
  if (!target) return fail('Path is outside the workspace.');
  if (/[\0\r\n]/.test(target) || ((deps.platform ?? process.platform) === 'win32' && target.includes('"'))) {
    return fail('Path contains unsupported characters.');
  }
  try {
    fs.statSync(target);
  } catch {
    return fail('Target path does not exist.');
  }
  const command = await firstAvailableCommand(def.commands, deps);
  if (!command) return fail(`Editor command not found: ${def.commands[0]}`);
  const args = resolveEditorArgs(def, target, input.line, input.column);
  try {
    const spawn = deps.spawn ?? nodeSpawn;
    const spec = buildEditorSpawnSpec(command, args, deps);
    const child = spawn(spec.command, spec.args, spec.options);
    if (typeof child?.once === 'function') {
      child.once('error', (/** @type {unknown} */ error) => {
        if (typeof deps.onSpawnError === 'function') deps.onSpawnError(/** @type {Error} */ (error));
        else console.warn('[editors] failed to launch editor:', error instanceof Error ? error.message : String(error));
      });
    }
    if (typeof child?.unref === 'function') child.unref();
    return { ok: true };
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Failed to launch editor');
  }
}

function defaultShell() {
  return require('electron').shell;
}

/**
 * Reveal an absolute path in the OS file manager.
 * @param {string} absolutePath
 * @param {{ shell?: { showItemInFolder: Function } }} [deps]
 */
function showItemInFolder(absolutePath, deps = {}) {
  const electronShell = deps.shell ?? defaultShell();
  electronShell.showItemInFolder(absolutePath);
  return { ok: true };
}

/**
 * Resolve a workspace-relative path and reveal it in the file manager.
 * @param {string} cwd
 * @param {string} relativePath
 * @param {{ shell?: { showItemInFolder: Function } }} [deps]
 */
function revealInFolder(cwd, relativePath, deps = {}) {
  const target = resolveInside(cwd, relativePath);
  if (!target) return fail('Path is outside the workspace.');
  return showItemInFolder(target, deps);
}

/**
 * Open a workspace file with the OS default handler (`shell.openPath`).
 * @param {{ cwd: string, relativePath: string }} input
 * @param {{ shell?: { openPath: Function } }} [deps]
 */
async function openWithSystemDefault(input = {}, deps = {}) {
  const target = resolveInside(input.cwd, input.relativePath);
  if (!target) return fail('Path is outside the workspace.');
  let realTarget;
  try {
    realTarget = fs.realpathSync.native(target);
    if (!fs.statSync(realTarget).isFile()) return fail('Target path is not a regular file.');
  } catch {
    return fail('Target path does not exist.');
  }
  if (!resolveInside(input.cwd, realTarget)) return fail('Path is outside the workspace.');
  const policy = evaluateOpenPathPolicy({
    requestedPath: target,
    resolvedPath: realTarget,
    isDirectory: false,
  });
  if (!policy.allowed) {
    return fail(policy.reason);
  }
  const electronShell = deps.shell ?? defaultShell();
  try {
    const error = await electronShell.openPath(realTarget);
    return error ? fail(error) : { ok: true };
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Unable to open file');
  }
}

module.exports = {
  EDITORS,
  listAvailableEditors,
  openInEditor,
  showItemInFolder,
  revealInFolder,
  openWithSystemDefault,
  setWorkspaceAuthority,
};
