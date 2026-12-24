'use strict';

const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { prependPath } = require('../shared/env-path');
const { safeRemove } = require('../shared/fs-safe');

const profileLockStore = new AsyncLocalStorage();

const DEFAULT_LOCK_WAIT_MS = 120_000;
const LOCK_MIN_DELAY_MS = 20;
const LOCK_MAX_DELAY_MS = 200;

/**
 * Resolve the pnpm distribution carried by the desktop or its source checkout.
 * Prefers the official locked pnpm@11.x shipped in `runtime/primary-runtime`
 * before falling back to legacy `resources/pnpm` or workspace `node_modules`.
 * @param {{ resourcesPath?: string, projectRoot?: string, isPackaged?: boolean }} [options]
 * @returns {string | null}
 */
function resolvePnpmEntry(options = {}) {
  const root = options.projectRoot || path.join(__dirname, '..', '..');
  const resourcesPath = options.resourcesPath !== undefined
    ? options.resourcesPath
    : (process.resourcesPath || '');
  const candidates = [];
  if (options.isPackaged !== false && resourcesPath) {
    candidates.push(
      path.join(resourcesPath, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
      path.join(resourcesPath, 'pnpm', 'bin', 'pnpm.mjs'),
    );
  }
  candidates.push(
    path.join(root, 'build', 'office-runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
    path.join(root, 'vendor', 'deepseek-harness', 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'),
    path.join(root, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'),
  );
  return candidates.find(file => fs.existsSync(file)) || null;
}

/**
 * Supply the installed CLI with Node and pnpm without a Windows batch script.
 * @param {string} cli
 * @param {string[]} args
 * @returns {string[]}
 */
function desktopCliArgs(cli, args) {
  const pnpm = resolvePnpmEntry();
  if (!pnpm) throw new Error('未找到桌面端内置的 pnpm。请重新安装当前版本；源码运行请先安装项目依赖。');
  const runner = path.join(__dirname, 'dsh-cli-runner.mjs')
    .replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  return [runner, cli, pnpm, ...args];
}

/**
 * Resolve the wrapper `runtime/bin` / `node-bin` directory carrying the
 * `ELECTRON_RUN_AS_NODE=1` + `--expose-internals` shim.
 * @param {{ platform?: string, resourcesPath?: string, projectRoot?: string, isPackaged?: boolean, harnessRoot?: string | null }} [options]
 * @returns {string | null}
 */
function resolveDesktopNodeBinDir(options = {}) {
  const platform = options.platform || process.platform;
  const shimName = platform === 'win32' ? 'node.cmd' : 'node';
  const resourcesPath = options.resourcesPath !== undefined
    ? options.resourcesPath
    : (process.resourcesPath || '');
  const projectRoot = options.projectRoot || path.join(__dirname, '..', '..');
  const candidates = [];
  if (options.isPackaged !== false && resourcesPath) {
    candidates.push(path.join(resourcesPath, 'runtime', 'bin'));
    candidates.push(path.join(resourcesPath, 'node-bin'));
  }
  if (options.harnessRoot) {
    candidates.push(path.join(options.harnessRoot, 'apps', 'desktop', 'scripts', 'node-bin'));
  }
  candidates.push(path.join(projectRoot, 'scripts', 'node-bin'));
  candidates.push(path.join(projectRoot, 'vendor', 'deepseek-harness', 'apps', 'desktop', 'scripts', 'node-bin'));
  return candidates.find(dir => fs.existsSync(path.join(dir, shimName))) || null;
}

/**
 * Build child spawn env for Electron `--expose-internals` CLI execution or fallback Node.
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {{
 *   executable?: string | null,
 *   nodeBinDir?: string | null,
 *   useElectronNodeMode?: boolean,
 *   extras?: string[],
 *   platform?: NodeJS.Platform,
 *   ci?: boolean,
 * }} [options]
 * @returns {NodeJS.ProcessEnv}
 */
function desktopPluginNodeEnv(baseEnv = process.env, options = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'ELECTRON_NO_ASAR') {
      delete env[key];
    }
  }
  const executable = options.executable ? String(options.executable).trim() : '';
  const useElectron = Boolean(options.useElectronNodeMode);
  if (useElectron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  if (executable && (useElectron || options.nodeBinDir)) {
    env.DSH_DESKTOP_NODE_EXECUTABLE = executable;
  }
  const extras = [];
  if (options.nodeBinDir && executable) {
    env.DSH_DESKTOP_NODE_BIN_DIR = options.nodeBinDir;
    extras.push(options.nodeBinDir);
  }
  for (const extra of options.extras || []) {
    if (extra) extras.push(extra);
  }
  if (extras.length > 0) {
    prependPath(env, extras, { platform: options.platform });
  }
  if (options.ci && !env.CI) {
    env.CI = '1';
  }
  return env;
}

/**
 * @typedef {{
 *   command: string,
 *   execArgs: string[],
 *   isElectron: boolean,
 *   nodeBinDir: string | null,
 *   env: Record<string, string>,
 * }} PluginNodeRunner
 */

/**
 * Resolve the runtime executable used to invoke the dsh plugin CLI:
 * prefer the desktop Electron binary (`ELECTRON_RUN_AS_NODE=1` + `--expose-internals`),
 * falling back to `resolveNodeBin` or `process.execPath` outside Electron.
 * @param {Record<string, unknown>} [config]
 * @param {{
 *   execPath?: string | null,
 *   versions?: NodeJS.ProcessVersions | { electron?: string },
 *   isElectron?: boolean,
 *   platform?: string,
 *   resourcesPath?: string,
 *   projectRoot?: string,
 *   isPackaged?: boolean,
 *   fallbackResolveNodeBin?: ((cfg: Record<string, unknown>) => string | null),
 * }} [options]
 * @returns {PluginNodeRunner | null}
 */
function resolvePluginNodeRunner(config = {}, options = {}) {
  const execPath = options.execPath !== undefined ? options.execPath : process.execPath;
  const versions = options.versions !== undefined ? options.versions : process.versions;
  const isElectron = options.isElectron !== undefined
    ? Boolean(options.isElectron)
    : Boolean((versions && versions.electron) || (execPath && /electron/i.test(path.basename(execPath))));
  const nodeBinDir = resolveDesktopNodeBinDir(options);
  if (isElectron && execPath) {
    return {
      command: execPath,
      execArgs: ['--expose-internals'],
      isElectron: true,
      nodeBinDir,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_DESKTOP_NODE_EXECUTABLE: execPath,
      },
    };
  }
  const fallbackNode = options.fallbackResolveNodeBin
    ? options.fallbackResolveNodeBin(config)
    : (typeof config?.nodeBin === 'string' && config.nodeBin.trim() ? config.nodeBin.trim() : null);
  const command = fallbackNode || execPath || null;
  if (!command) {
    return null;
  }
  return {
    command,
    execArgs: [],
    isElectron: false,
    nodeBinDir: null,
    env: {},
  };
}

/** @param {number} ms @param {AbortSignal | undefined} signal @returns {Promise<void>} */
function sleepLockWait(ms, signal) {
  if (!signal) {
    return new Promise(resolve => setTimeout(() => resolve(undefined), ms));
  }
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error('已取消等待安装队列'), { name: 'AbortError' }));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('已取消等待安装队列'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** @param {number} pid */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {{ code?: string }} */ (error)?.code !== 'ESRCH';
  }
}

/** @param {string} lockFile */
async function readLockPid(lockFile) {
  try {
    const raw = await fs.promises.readFile(lockFile, 'utf8');
    const match = /^\s*(\d+)/.exec(raw);
    if (!match) return null;
    const pid = Number.parseInt(match[1], 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch (error) {
    const code = /** @type {{ code?: string }} */ (error)?.code;
    if (code === 'ENOENT' || code === 'EPERM' || code === 'EBUSY') return null;
    throw error;
  }
}

/** @param {unknown} error @param {string} lockFile @param {string} platform */
async function isContentionError(error, lockFile, platform) {
  const code = /** @type {{ code?: string }} */ (error)?.code;
  if (code === 'EEXIST') return true;
  if (platform !== 'win32' || code !== 'EPERM') return false;
  try {
    await fs.promises.lstat(lockFile);
    return true;
  } catch (statError) {
    const statCode = /** @type {{ code?: string }} */ (statError)?.code;
    if (statCode === 'ENOENT') return false;
    throw statError;
  }
}

/** @param {string} lockFile @param {number} deadPid */
async function reclaimDeadLock(lockFile, deadPid) {
  const guardFile = `${lockFile}.takeover`;
  let guardHandle = null;
  try {
    guardHandle = await fs.promises.open(guardFile, 'wx');
    await guardHandle.writeFile(`${process.pid}\n`, 'utf8');
    await guardHandle.close();
    guardHandle = null;
    const currentPid = await readLockPid(lockFile);
    if (currentPid === deadPid) {
      await safeRemove(lockFile);
    }
  } catch (error) {
    const code = /** @type {{ code?: string }} */ (error)?.code;
    if (code !== 'EEXIST' && code !== 'ENOENT' && code !== 'EPERM') {
      throw error;
    }
  } finally {
    if (guardHandle) {
      await guardHandle.close().catch(() => { /* Best-effort close on aborted guard acquisition. */ });
    }
    await safeRemove(guardFile);
  }
}

/**
 * Coordinate mutations of `profiles/web/package.json` and installed bundles
 * using the same `package.json.lock` (`wx` PID + dead-PID takeover) protocol
 * as `@deepseek-ai/dsh-atomic-write`.
 * @template T
 * @param {string} profileDir
 * @param {() => Promise<T>} operation
 * @param {{ waitMs?: number, minDelayMs?: number, maxDelayMs?: number, signal?: AbortSignal, platform?: string }} [options]
 * @returns {Promise<T>}
 */
async function withProfilePackageLock(profileDir, operation, options = {}) {
  await fs.promises.mkdir(profileDir, { recursive: true });
  const lockFile = path.join(profileDir, 'package.json.lock');
  const platform = options.platform || process.platform;
  const lockKey = platform === 'win32' ? path.resolve(lockFile).toLowerCase() : path.resolve(lockFile);
  const held = profileLockStore.getStore();
  if (held && held.has(lockKey)) {
    return operation();
  }
  const waitMs = options.waitMs ?? DEFAULT_LOCK_WAIT_MS;
  const minDelayMs = options.minDelayMs ?? LOCK_MIN_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? LOCK_MAX_DELAY_MS;
  const deadline = Date.now() + waitMs;
  let delayMs = minDelayMs;
  let acquired = false;
  while (!acquired) {
    if (options.signal?.aborted) {
      throw Object.assign(new Error('已取消等待安装队列'), { name: 'AbortError' });
    }
    let handle = null;
    try {
      handle = await fs.promises.open(lockFile, 'wx');
      await handle.writeFile(`${process.pid}\n`, 'utf8');
      await handle.close();
      handle = null;
      acquired = true;
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => { /* Best-effort close before lock retry. */ });
      }
      if (!(await isContentionError(error, lockFile, platform))) {
        throw error;
      }
      const holderPid = await readLockPid(lockFile);
      if (holderPid && holderPid !== process.pid && !isPidAlive(holderPid)) {
        await reclaimDeadLock(lockFile, holderPid);
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('等待配置文件解锁超时，请关闭其他 Wisle 窗口后重试。'), { code: 'FILE_LOCK_TIMEOUT', detail: lockFile });
      }
      await sleepLockWait(Math.min(delayMs, Math.max(1, deadline - Date.now())), options.signal);
      delayMs = Math.min(maxDelayMs, delayMs * 2);
    }
  }
  const nextHeld = new Set(held || []);
  nextHeld.add(lockKey);
  try {
    return await profileLockStore.run(nextHeld, operation);
  } finally {
    await safeRemove(lockFile);
  }
}

module.exports = {
  resolvePnpmEntry,
  desktopCliArgs,
  resolveDesktopNodeBinDir,
  desktopPluginNodeEnv,
  resolvePluginNodeRunner,
  withProfilePackageLock,
};
