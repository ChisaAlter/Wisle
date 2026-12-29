'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { compareVersions } = require('../components/registry');
const { probeGateway, toLoopbackHostPort } = require('./detect');
const { readJsonSafe } = require('./runtime');

const VERSION_CHECK_TIMEOUT_MS = 5000;
const RESTART_WAIT_MS = 15_000;
const OFFICIAL_BINARY_NAME = /^magpie(?:-(?:cli-)?(?:windows|darwin|linux)-(?:amd64|arm64))?(?:\.exe)?$/i;

/** @param {number} pid @param {NodeJS.Platform} platform @param {Function} runTool */
async function executableForPid(pid, platform, runTool) {
  if (platform === 'linux') return fs.readlink(`/proc/${pid}/exe`);
  if (platform === 'win32') {
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return (await runTool(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-Process -Id ${pid} -ErrorAction Stop).Path`,
    ], { encoding: 'utf8', windowsHide: true, timeout: VERSION_CHECK_TIMEOUT_MS })).trim();
  }
  return (await runTool('/bin/ps', ['-ww', '-p', String(pid), '-o', 'comm='],
    { encoding: 'utf8', timeout: VERSION_CHECK_TIMEOUT_MS })).trim();
}

/** @param {string} exe @param {string} addr @param {(percent: number) => void} onProgress */
function runExternalUpdater(exe, addr, onProgress) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, ['update', '--addr', addr], { windowsHide: true, encoding: 'utf8' }, (error) => {
      if (error) reject(new Error('Magpie 更新未完成，请重试。'));
      else resolve(undefined);
    });
    let tail = '';
    child.stderr?.on('data', (chunk) => {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop() || '';
      for (const line of lines) {
        const percent = /^\s*(\d{1,3})%\s+\d+\.\d+\/\d+\.\d+ MB/.exec(line);
        if (percent && Number(percent[1]) <= 100) onProgress(Number(percent[1]));
      }
    });
  });
}

/** @param {any} ctx */
async function resolveExternalExecutable({ gateway, root, configDir, platform, runTool, resolveExecutable }) {
  const listening = readJsonSafe(path.join(configDir, 'gateway.json'));
  if (!Number.isSafeInteger(gateway.pid) || gateway.pid <= 0
    || listening?.pid !== gateway.pid || typeof listening?.addr !== 'string'
    || toLoopbackHostPort(listening.addr) !== gateway.addr) {
    throw new Error('找不到本机 Magpie 安装位置，请重新安装。');
  }
  const candidate = await resolveExecutable(gateway.pid, platform, runTool);
  if (!path.isAbsolute(candidate) || !OFFICIAL_BINARY_NAME.test(path.basename(candidate))) {
    throw new Error('当前 Magpie 安装不支持在线更新，请重新安装 Magpie。');
  }
  const exe = await fs.realpath(candidate);
  const relative = path.relative(root, exe);
  if (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    throw new Error('Magpie 由启动器管理，请通过启动器更新。');
  }
  return exe;
}

/** @param {any} ctx */
async function updateExternalMagpie(ctx) {
  const {
    gateway, configDir, runTool, report, fetchJson, fetchImpl,
    resolveExternalExecutable: resolveExecutable = executableForPid,
    runExternalUpdater: runUpdater = runExternalUpdater,
    externalRestartWaitMs: restartWaitMs = RESTART_WAIT_MS,
  } = ctx;
  const exe = await resolveExternalExecutable({ ...ctx, resolveExecutable });
  const probe = () => probeGateway(gateway.addr, { fetchJson, fetchImpl });
  if ((await probe())?.pid !== gateway.pid) {
    throw new Error('Magpie 状态已变化，请刷新组件列表后再更新。');
  }

  report('check');
  await runUpdater(exe, gateway.addr, (/** @type {number} */ percent) => report('download', percent));
  const stdout = await runTool(exe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: VERSION_CHECK_TIMEOUT_MS });
  const version = /^magpie v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)\s*$/m.exec(stdout)?.[1];
  if (!version) throw new Error('无法确认本机 Magpie 的安装版本，请重新安装 Magpie。');
  if (compareVersions(version, gateway.version) <= 0) {
    return `Magpie v${gateway.version} 已是最新版本。`;
  }

  report('wait');
  const deadline = Date.now() + restartWaitMs;
  do {
    const current = await probe();
    if (current && !current.draining && compareVersions(current.version, version) >= 0) return '';
    if (Date.now() >= deadline) break;
    await delay(500);
  } while (Date.now() < deadline);
  return `Magpie v${version} 已安装，但新版本尚未生效。请重启 Magpie 或稍后重试。`;
}

module.exports = { updateExternalMagpie };
