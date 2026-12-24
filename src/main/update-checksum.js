'use strict';

// Leaf checksum, retry, and installer-path helpers shared by src/main/update.js
// and src/main/update-updater.js without introducing a circular require.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app } = require('electron');
const { systemFetch } = require('./system-proxy');
const { sanitizeDownloadFilename } = require('./download-path');

/** API check budget: a hung GitHub must not stall the cold-start gate. */
const CHECK_TIMEOUT_MS = 10_000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ERR_PROXY_TUNNEL',
]);

/** @type {((includeAuth: boolean, url: string) => Record<string, string>) | null} */
let checksumHeadersProvider = null;

/** @param {((includeAuth: boolean, url: string) => Record<string, string>) | null} provider */
function setChecksumHeadersProvider(provider) {
  checksumHeadersProvider = typeof provider === 'function' ? provider : null;
}

function cancelledError() {
  const error = Object.assign(new Error('下载已取消'), {
    name: 'AbortError',
    code: 'ERR_UPDATER_CANCELLED',
  });
  return error;
}

/** @param {unknown} error */
function isTimeoutError(error) {
  return error instanceof Error
    && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * @template T
 * @param {(attempt: number, remainingMs: number) => Promise<T>} run
 * @param {{ timeoutMs: number, signal?: AbortSignal, maxAttempts?: number, retryDelayMs?: number, onRetry?: (info: { retrying: boolean, attempt: number, maxAttempts: number }) => void }} options
 * @returns {Promise<T>}
 */
async function runDownloadAttempts(run, {
  timeoutMs, signal, maxAttempts = 3, retryDelayMs = 1000, onRetry,
}) {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw cancelledError();
    try {
      return await run(attempt, Math.max(1, deadline - Date.now()));
    } catch (error) {
      if (signal?.aborted) throw cancelledError();
      const retryable = Boolean(error && typeof error === 'object' && /** @type {any} */ (error).retryable);
      if (!retryable || attempt === maxAttempts || Date.now() >= deadline) throw error;
      onRetry?.({ retrying: true, attempt: attempt + 1, maxAttempts });
      try {
        await delay(Math.min(retryDelayMs * attempt, Math.max(1, deadline - Date.now())), undefined, { signal });
      } catch { throw cancelledError(); }
    }
  }
  throw new Error('下载重试次数无效');
}

/**
 * Parse `sha512sum` output: one `<128-hex>  <filename>` line per asset
 * (`*` binary-mode marker tolerated).
 * @param {string} text
 * @returns {Map<string, string>} filename -> lower-case hex digest
 */
function parseSha512Sums(text) {
  const sums = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^([0-9a-fA-F]{128})\s+\*?(.+?)\s*$/);
    if (match) {
      sums.set(match[2], match[1].toLowerCase());
    }
  }
  return sums;
}

/**
 * @param {string} file
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
function sha512HexOfFile(file, signal) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    const stream = fs.createReadStream(file, { signal });
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * @param {unknown} error
 * @param {AbortSignal | undefined} signal
 * @param {AbortSignal} requestSignal
 */
function classifyChecksumFetchError(error, signal, requestSignal) {
  if (signal?.aborted) return cancelledError();
  const errObj = /** @type {any} */ (error);
  if (String(errObj?.code || '').startsWith('HTTP_ERROR_')) return error;
  const code = errObj?.code || errObj?.cause?.code;
  const timedOut = requestSignal.aborted || isTimeoutError(error)
    || ['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code);
  return Object.assign(new Error(timedOut ? '验证清单下载超时，请检查网络后重试。' : '验证清单下载失败，请检查网络后重试。'), {
    detail: errObj?.message || String(error),
    code: timedOut ? 'ETIMEDOUT' : code || 'ERR_UPDATER_CHECKSUM_FETCH_FAILED',
    retryable: timedOut || RETRYABLE_NETWORK_CODES.has(code),
  });
}

/**
 * Read one exact SHA512SUMS.txt entry. Base validation and recovery share
 * this manifest rather than fetching it again for each local candidate.
 * @param {string} assetName - original release asset name (manifest key).
 * @param {string} checksumUrl - browser_download_url of SHA512SUMS.txt.
 * @param {{ signal?: AbortSignal, maxAttempts?: number, retryDelayMs?: number, attemptTimeoutMs?: number, onRetry?: (info: { retrying: boolean, attempt: number, maxAttempts: number }) => void }} [options]
 */
async function readAssetChecksum(assetName, checksumUrl, {
  signal, maxAttempts = 3, retryDelayMs = 1000, attemptTimeoutMs = CHECK_TIMEOUT_MS, onRetry,
} = {}) {
  return runDownloadAttempts(async (_attempt, remainingMs) => {
    const requestSignal = AbortSignal.timeout(Math.max(1, Math.min(attemptTimeoutMs, remainingMs)));
    let text;
    try {
      const headers = checksumHeadersProvider
        ? checksumHeadersProvider(true, checksumUrl)
        : { Accept: 'application/octet-stream' };
      const response = await systemFetch(checksumUrl, {
        headers,
        signal: signal ? AbortSignal.any([signal, requestSignal]) : requestSignal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error('验证清单下载失败，请稍后重试。'), {
          detail: `HTTP ${response.status}`,
          code: `HTTP_ERROR_${response.status}`, retryable: RETRYABLE_HTTP_STATUSES.has(response.status),
        });
      }
      // The same per-attempt deadline covers both headers and the complete body.
      text = await response.text();
    } catch (error) {
      throw classifyChecksumFetchError(error, signal, requestSignal);
    }
    if (signal?.aborted) throw cancelledError();
    const expected = parseSha512Sums(text).get(assetName);
    if (!expected) {
      throw Object.assign(new Error('验证清单不完整，请重新检查更新。'), { code: 'ERR_UPDATER_CHECKSUM_ENTRY_MISSING', detail: assetName });
    }
    return expected;
  }, {
    signal, maxAttempts, retryDelayMs,
    timeoutMs: maxAttempts * attemptTimeoutMs + retryDelayMs * maxAttempts * (maxAttempts - 1) / 2,
    onRetry,
  });
}

/**
 * @param {{ assetName?: string }} info
 * @param {{ userDataDir?: string }} [options]
 */
function fullInstallerPath(info, { userDataDir } = {}) {
  const dir = path.join(userDataDir || app.getPath('userData'), 'updates');
  const safeName = sanitizeDownloadFilename(info.assetName || 'Wisle-Setup.exe');
  return path.join(dir, safeName);
}

module.exports = {
  CHECK_TIMEOUT_MS,
  RETRYABLE_HTTP_STATUSES,
  RETRYABLE_NETWORK_CODES,
  setChecksumHeadersProvider,
  cancelledError,
  isTimeoutError,
  runDownloadAttempts,
  parseSha512Sums,
  sha512HexOfFile,
  readAssetChecksum,
  fullInstallerPath,
};
