'use strict';

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { normalizeDownloadError } = require('./download-error');
const { agentFor, hasUpdateProxy, explainUpdateProxyFailure } = require('./system-proxy');
const { checkInstallSpace } = require('./install-space');
const { RETRYABLE_HTTP_STATUSES, RETRYABLE_NETWORK_CODES, cancelledError, runDownloadAttempts } = require('./update-checksum');

const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 60_000;

/** @typedef {(firstHop: boolean, url: string | URL) => Record<string, string>} DownloadHeaders */

/** @param {string} dest */
function cleanupPartial(dest) {
  try {
    fs.unlinkSync(dest);
  } catch {
    // ignore missing partials
  }
}

/**
 * @typedef {{offset: number, total: number, validator?: string | null, validatorHeader?: 'etag' | 'last-modified'}} ResumeState
 * @typedef {{timeoutMs?: number, signal?: AbortSignal, maxAttempts?: number, retryDelayMs?: number,
 *   connectionTimeoutMs?: number, idleTimeoutMs?: number, resume?: boolean, resumeState?: ResumeState | null,
 *   keepPartial?: boolean, agent?: import('node:https').Agent | null}} DownloadOptions
 * @typedef {{phase: string, stage?: string, percent?: number | null, received?: number, total?: number,
 *   bytesPerSecond?: number, resumed?: boolean, cached?: boolean, retrying?: boolean, attempt?: number,
 *   maxAttempts?: number, differential?: boolean}} TransferProgress
 * @typedef {(progress: TransferProgress) => void} ProgressHandler
 */

/** @param {DownloadHeaders} downloadHeaders */
function createFileDownloader(downloadHeaders) {
  /**
   * @param {string} url
   * @param {string} dest
   * @param {ProgressHandler} [onProgress]
   * @param {DownloadOptions} [options]
   */
  return async function downloadFile(url, dest, onProgress, options = {}) {
    const { timeoutMs = DOWNLOAD_TIMEOUT_MS, signal, maxAttempts = 3 } = options;
    // Only checksum-backed release downloads may reuse bytes. This state belongs
    // to this exact operation/URL, never an unverified partial from an earlier
    // run — unless the caller owns a persisted state for the same checksum
    // (update center), whose bytes are verified as a whole at the end.
    const resumeState = options.resumeState || (options.resume ? { offset: 0, total: 0, validator: null } : null);
    try {
      // Redirect hops (GitHub -> signed asset host) reuse the first hop's proxy decision.
      let agent = options.agent === undefined ? await agentFor(url) : options.agent;
      return await runDownloadAttempts((attempt, remainingMs) => downloadFileOnce(downloadHeaders, url, dest,
        (progress) => onProgress?.({ ...progress, attempt, maxAttempts }),
        { ...options, agent, resumeState, signal, timeoutMs: remainingMs }).catch((error) => {
        // A dead or refusing system proxy must not block a reachable direct route.
        // A proxy the user chose is retried like any transient failure but never bypassed.
        if (agent && error.proxyFailure) {
          if (!hasUpdateProxy()) agent = null;
          error.retryable = true;
        }
        throw error;
      }), {
        ...options, timeoutMs, signal, maxAttempts,
        onRetry: (retry) => onProgress?.({ phase: 'download', ...retry, percent: null,
          received: resumeState?.offset || 0, total: resumeState?.total || 0 }),
      });
    } catch (error) {
      // keepPartial: a paused or failed transfer keeps its written bytes for a
      // later resume; the caller owns cleanup.
      if (!(options.keepPartial && resumeState && resumeState.offset > 0)) cleanupPartial(dest);
      throw explainUpdateProxyFailure(normalizeDownloadError(error));
    }
  };
}

/**
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {ResumeState} resume
 * @param {number} length
 */
function resumedBody(headers, resume, length) {
  const { offset, total, validator, validatorHeader } = resume;
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] || '');
  const current = validatorHeader && headers[validatorHeader];
  if (!range || Number(range[1]) !== offset || Number(range[2]) !== total - 1 || Number(range[3]) !== total
    || (length && length !== total - offset) || (validator && current && current !== validator)) {
    throw Object.assign(new Error('下载续传响应与原文件不一致'), { code: 'ERR_UPDATER_INVALID_RANGE' });
  }
  return { initial: offset, total };
}

/**
 * Validate the server's range before opening the destination. A full 200
 * replaces any saved bytes. A 206 may omit the original validator on retries.
 * @param {import('node:http').IncomingMessage} response
 * @param {ResumeState | null | undefined} resume
 */
function downloadBody({ statusCode, headers }, resume) {
  const resumed = resume && resume.offset > 0 && statusCode === 206;
  if (statusCode !== 200 && !resumed) {
    throw Object.assign(new Error(`下载失败（HTTP ${statusCode}）`), {
      code: `HTTP_ERROR_${statusCode}`, retryable: statusCode !== undefined && RETRYABLE_HTTP_STATUSES.has(statusCode),
    });
  }
  if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') {
    throw Object.assign(new Error('下载服务器返回了压缩的安装包传输'), { code: 'ERR_UPDATER_INVALID_RANGE' });
  }
  const length = Number(headers['content-length']) || 0;
  if (resumed) return resumedBody(headers, resume, length);
  if (resume) {
    resume.offset = 0;
    resume.total = length;
    const etag = headers.etag;
    resume.validatorHeader = etag && !etag.startsWith('W/') ? 'etag' : 'last-modified';
    resume.validator = headers[resume.validatorHeader] || null;
  }
  return { initial: 0, total: length };
}

/**
 * @param {DownloadHeaders} downloadHeaders
 * @param {string} url
 * @param {string} dest
 * @param {ProgressHandler} onProgress
 * @param {DownloadOptions} options
 * @returns {Promise<string>}
 */
function downloadFileOnce(downloadHeaders, url, dest, onProgress, {
  timeoutMs = DOWNLOAD_TIMEOUT_MS, signal, idleTimeoutMs = 45_000, connectionTimeoutMs = 20_000, resumeState, agent,
  keepPartial = false,
} = {}) {
  if (signal?.aborted) {
    return Promise.reject(cancelledError());
  }
  return new Promise((resolve, reject) => {
    const offset = resumeState?.offset || 0;
    /** @type {import('node:fs').WriteStream | undefined} */
    let file;
    let settled = false;
    /** @type {Error & { retryable?: boolean }} */
    let failureError;
    // True only while queued writes drain for a resume (file.end()); a stream
    // destroyed on purpose reports its pending writes as ERR_STREAM_DESTROYED.
    let draining = false;
    /** @type {import('node:http').ClientRequest | undefined} */
    let activeRequest;
    /** @type {import('node:http').IncomingMessage | undefined} */
    let activeResponse;
    /** @type {NodeJS.Timeout} */
    let inactivityTimer;
    const started = Date.now();
    /** @param {number} ms @param {string} message */
    const armInactivity = (ms, message) => {
      clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => fail(Object.assign(new Error(message), { retryable: true, code: 'ETIMEDOUT' })), ms);
    };
    const onAbort = () => fail(cancelledError());
    const finishAttempt = () => {
      settled = true;
      clearTimeout(deadline);
      clearTimeout(inactivityTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    /** @param {unknown} error */
    const fail = (error) => {
      if (settled) return;
      finishAttempt();
      failureError = error instanceof Error ? error : new Error(String(error));
      if (file) activeResponse?.unpipe?.(file);
      activeResponse?.destroy?.();
      activeRequest?.destroy();
      const finish = () => {
        // Wait until writes close: network data events can be ahead of the
        // actual file. The next Range starts at bytes safely written to disk.
        const keepBytes = keepPartial ? failureError.retryable || signal?.aborted : failureError.retryable && !signal?.aborted;
        if (resumeState && keepBytes && resumeState.total > 0) {
          try { resumeState.offset = fs.statSync(dest).size; } catch { resumeState.offset = 0; }
          if (resumeState.offset >= resumeState.total) resumeState.offset = 0;
        } else if (resumeState) resumeState.offset = 0;
        if (!resumeState?.offset) cleanupPartial(dest);
        reject(failureError);
      };
      if (file) {
        file.once('close', finish);
        if (resumeState && failureError.retryable && !file.destroyed) {
          draining = true;
          file.end();
        } else file.destroy();
      } else finish();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // One wall-clock budget for the whole download (all redirect hops): a
    // stalled connection must not park the launcher on "下载 0%" forever.
    const deadline = setTimeout(() => {
      fail(new Error(`下载超时（${Math.round(timeoutMs / 60_000)} 分钟）`));
    }, timeoutMs);
    /** @param {string} target @param {number} hops */
    const visit = (target, hops) => {
      if (settled) return;
      if (hops > 8) {
        fail(new Error('Too many redirects'));
        return;
      }
      armInactivity(connectionTimeoutMs, '下载连接超时，请检查网络或切换下载线路');
      /** @type {import('node:http').ClientRequest} */
      let request;
      const headers = downloadHeaders(hops === 0, target);
      headers['Accept-Encoding'] = 'identity';
      if (offset > 0) {
        headers.Range = `bytes=${offset}-`;
        if (resumeState?.validator) headers['If-Range'] = resumeState.validator;
      }
      try { request = https.get(target, {
        headers,
        ...(agent && /^https:/i.test(target) ? { agent } : {}),
      }, (response) => {
        if (settled) { response.resume(); return; }
        // The redirect body can close after the replacement stream has begun.
        response.on('error', (error) => {
          if (response !== activeResponse) return;
          fail(Object.assign(new Error(`下载连接中断：${error.message || String(error)}`), { retryable: true }));
        });
        const location = response.headers.location;
        if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && location) {
          response.resume();
          try { visit(new URL(location, target).href, hops + 1); } catch (error) { fail(error); }
          return;
        }
        activeResponse = response;
        response.on('aborted', () => {
          fail(Object.assign(new Error('下载连接中断（服务器提前断开）'), { retryable: true }));
        });
        let initial, total, stream;
        try {
          ({ initial, total } = downloadBody(response, resumeState));
          if (total > 0) checkInstallSpace(path.dirname(dest), total - initial);
          stream = fs.createWriteStream(dest, { flags: initial ? 'a' : 'w' });
          file = stream;
        } catch (error) {
          fail(error);
          return;
        }
        stream.on('error', (error) => {
          // A network failure may already be draining queued writes for resume.
          // Disk failure during that drain is terminal and must replace the
          // retryable transport error before close decides whether to retry.
          if (!failureError) fail(error);
          else if (draining) failureError = error;
        });
        armInactivity(idleTimeoutMs, '下载连接长时间无数据，请检查网络或切换下载线路');
        let received = initial;
        let lastProgressAt = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          armInactivity(idleTimeoutMs, '下载连接长时间无数据，请检查网络或切换下载线路');
          received += chunk.length;
          if (total > 0 && received > total) {
            fail(Object.assign(new Error('下载响应超出声明的文件大小'), { code: 'ERR_UPDATER_INVALID_RANGE' }));
            return;
          }
          const now = Date.now();
          if (now - lastProgressAt >= 250 || received === total) {
            lastProgressAt = now;
            onProgress({
              phase: 'download',
              percent: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : null,
              received,
              total,
              bytesPerSecond: (received - initial) / Math.max(1, (Date.now() - started) / 1000),
              resumed: initial > 0,
            });
          }
        });
        response.once('end', () => clearTimeout(inactivityTimer));
        response.pipe(stream);
        stream.on('finish', () => {
          if (settled) {
            return;
          }
          if (total > 0 && received !== total) {
            fail(Object.assign(new Error(`下载不完整（${received}/${total} 字节），已删除未完成文件`), { retryable: true }));
            return;
          }
          finishAttempt();
          stream.close(() => resolve(dest));
        });
      }); } catch (error) { fail(error); return; }
      activeRequest = request;
      request.on('error', (/** @type {NodeJS.ErrnoException} */ error) => {
        if (request !== activeRequest) return;
        fail(Object.assign(error, { retryable: Boolean(error.code && RETRYABLE_NETWORK_CODES.has(error.code)) }));
      });
    };
    visit(url, 0);
  });
}

module.exports = { createFileDownloader, cleanupPartial, DOWNLOAD_TIMEOUT_MS };
