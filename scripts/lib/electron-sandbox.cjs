'use strict';

/**
 * Shared sandbox decision for tests that launch a real Electron binary.
 *
 * Chromium's Linux sandbox needs the SUID-root `chrome-sandbox` helper next to
 * the Electron executable. Unpacked dev trees often ship it without the setuid
 * bit (and unprivileged user namespaces may be unavailable), so tests disable
 * the sandbox through the supported `ELECTRON_DISABLE_SANDBOX=1` knob. Product
 * launch paths never go through this helper.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

/**
 * @param {string} electronBinary - absolute path of the Electron executable
 * @param {object} [deps]
 * @param {(file: string) => Pick<fs.Stats, 'uid' | 'mode'>} [deps.statSync] - injected for tests
 * @returns {boolean} true when the SUID helper can actually sandbox Chromium
 */
function chromeSandboxUsable(electronBinary, { statSync = fs.statSync } = {}) {
  const helper = path.join(path.dirname(electronBinary), 'chrome-sandbox');
  let stat;
  try {
    stat = statSync(helper);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
  // Root-owned plus setuid plus rwxr-xr-x, the mode Chromium checks for.
  return stat.uid === 0 && (stat.mode & 0o4755) === 0o4755;
}

/**
 * @param {string} electronBinary - absolute path of the Electron executable
 * @param {object} [deps] - injected for tests
 * @param {string} [deps.platform]
 * @param {() => number} [deps.getuid]
 * @param {(file: string) => Pick<fs.Stats, 'uid' | 'mode'>} [deps.statSync]
 * @returns {boolean} true when the test child must run with the sandbox off
 */
function shouldDisableElectronSandbox(electronBinary, {
  platform = process.platform,
  getuid = process.getuid,
  statSync = fs.statSync,
} = {}) {
  if (platform !== 'linux') return false;
  // Chromium refuses the sandbox when the test itself runs as root.
  if (getuid && getuid() === 0) return true;
  return !chromeSandboxUsable(electronBinary, { statSync });
}

/**
 * @param {string} electronBinary - absolute path of the Electron executable
 * @param {NodeJS.ProcessEnv} [baseEnv] - caller env, not mutated
 * @param {Parameters<typeof shouldDisableElectronSandbox>[1]} [deps]
 * @returns {NodeJS.ProcessEnv} env with ELECTRON_DISABLE_SANDBOX when needed
 */
function electronTestEnv(electronBinary, baseEnv = process.env, deps) {
  const env = { ...baseEnv };
  if (shouldDisableElectronSandbox(electronBinary, deps)) {
    env.ELECTRON_DISABLE_SANDBOX = '1';
  }
  // Electron 内嵌的 Node 默认把 node-compile-cache 写进 TMPDIR，残留会触发
  // run-tests 的临时目录门禁；测试子进程不需要它（#478）。
  env.NODE_DISABLE_COMPILE_CACHE = '1';
  return env;
}

/**
 * 终止测试子进程并等它真正退出：SIGTERM 后最多等 waitMs，仍未退出就升级
 * SIGKILL 再最多等 killWaitMs。超时路径里调用方随后才 reject 并回收
 * 临时目录，保证渲染进程已释放 profile 文件（#478）。
 * @param {import('node:child_process').ChildProcess} child
 * @param {number} [waitMs]
 * @param {number} [killWaitMs]
 * @returns {Promise<boolean>} true 表示等来了 exit，false 表示两轮等待都耗尽
 */
function terminateChild(child, waitMs = 10_000, killWaitMs = 5_000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    /** @type {NodeJS.Timeout | undefined} */
    let killTimer;
    const giveUp = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已退出的子进程 kill 抛错属正常竞态。 */ }
      killTimer = setTimeout(() => resolve(false), killWaitMs);
    }, waitMs);
    child.once('exit', () => {
      clearTimeout(giveUp);
      clearTimeout(killTimer);
      resolve(true);
    });
    try { child.kill(); } catch { /* 已退出的子进程 kill 抛错属正常竞态。 */ }
  });
}

/**
 * Run a renderer fixture in its own Electron process and read its tagged JSON
 * line. Wait for stdio to close before parsing: exit alone can lose the final
 * chunk. On timeout, release the profile before the test removes its directory.
 * @param {string} electron
 * @param {string[]} args
 * @param {string} marker
 * @param {number} [timeoutMs]
 * @returns {Promise<unknown>}
 */
async function runElectronFixture(electron, args, marker, timeoutMs = 30_000) {
  const child = spawn(electron, args, {
    env: electronTestEnv(electron, { ...process.env, ELECTRON_RUN_AS_NODE: undefined }),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(async () => {
      timedOut = true;
      await terminateChild(child);
      reject(new Error(`${marker} fixture timed out after ${timeoutMs}ms\n${stderr}\n${stdout}`));
    }, timeoutMs);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', status => {
      clearTimeout(timer);
      if (!timedOut) resolve(status);
    });
  });
  const record = stdout.split(/\r?\n/).find(line => line.startsWith(marker));
  if (code !== 0 || !record) throw new Error(`${marker} fixture exited with ${code}\n${stderr}\n${stdout}`);
  return JSON.parse(record.slice(marker.length));
}

module.exports = {
  runElectronFixture,
  chromeSandboxUsable,
  shouldDisableElectronSandbox,
  electronTestEnv,
  terminateChild,
};
