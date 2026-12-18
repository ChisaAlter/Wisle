'use strict';

const { signalProcessTree } = require('../shared/process-tree');

const DEFAULT_PLUGIN_CMD_TIMEOUT_MS = 180_000;
const TIMEOUT_KILL_GRACE_MS = 3_000;
const DIAGNOSTIC_SUMMARY_MAX_CHARS = 240;

/**
 * Extract the last meaningful diagnostic line from pnpm/dsh output so users see
 * actionable root causes instead of a bare generic failure string.
 * @param {string} log
 * @returns {string}
 */
function extractDiagnosticSummary(log) {
  const cleaned = String(log || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const lines = cleaned.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (/^(?:Progress:|Packages:\s*[+-]|Scope:|Done in\s|\u2502|─+)/i.test(line)) continue;
    return line.length > DIAGNOSTIC_SUMMARY_MAX_CHARS
      ? `${line.slice(0, DIAGNOSTIC_SUMMARY_MAX_CHARS - 1)}…`
      : line;
  }
  return '';
}

/**
 * Arm a bounded process-tree timeout for a spawned plugin CLI child process so
 * hung installs can never deadlock `withPluginLock` indefinitely.
 * @param {import('node:child_process').ChildProcess} child
 * @param {number} timeoutMs
 * @param {(message: string) => void} onTimeout
 * @returns {{ clear: () => void }}
 */
function armPluginCommandTimeout(child, timeoutMs, onTimeout) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let killTimer = null;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      if (child.pid) {
        signalProcessTree(child.pid, { signal: 'SIGTERM' });
        killTimer = setTimeout(() => {
          if (child.pid) signalProcessTree(child.pid, { signal: 'SIGKILL' });
        }, TIMEOUT_KILL_GRACE_MS);
        killTimer.unref?.();
      }
      onTimeout(`插件命令执行超时（>${Math.round(timeoutMs / 1000)}s），已终止进程树`);
    }, timeoutMs);
    timer.unref?.();
  }
  return {
    clear() {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    },
  };
}

/**
 * Format a failed plugin install result with actionable diagnostic context.
 * @param {Record<string, any>} result
 * @param {string} pinned
 */
function failedInstall(result, pinned) {
  const log = String(result.log || '');
  const summary = extractDiagnosticSummary(log);
  const failure = result.timedOut
    ? '安装超时：插件安装进程超过时间限制，请检查网络、代理或仓库访问权限后重试'
    : /ERR_PNPM_UNEXPECTED_(?:STORE|VIRTUAL_STORE)|ERR_PNPM_MODULES_BREAKING_CHANGE/.test(log)
      ? '插件依赖目录与当前版本不兼容；已保留原有文件以便排查，请导出日志后修复或重置插件目录'
      : /ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_NO_MATCHING_VERSION_INSIDE_WORKSPACE/.test(log)
        ? '目标包版本不可用或被发布时间保护限制；未绕过保护，请稍后重试'
        : /ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|fetch failed/i.test(log)
          ? '下载失败：请检查网络、代理及仓库访问权限后重试'
          : (summary ? `安装失败：${summary}` : '安装失败');
  return {
    ...result,
    spec: pinned,
    error: result.needsAllowBuilds ? '需要允许该插件在本机执行构建脚本' : failure,
  };
}

module.exports = {
  DEFAULT_PLUGIN_CMD_TIMEOUT_MS,
  armPluginCommandTimeout,
  failedInstall,
};
