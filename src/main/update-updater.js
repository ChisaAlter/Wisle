'use strict';

// The explicit NSIS differential channel. update.js owns whole-file downloads,
// SHA512 verification and the protected installation commit. This wrapper must
// never substitute a whole-file transfer when the user selected incremental.

/** @import {DeltaError, DeltaResult, DeltaTarget, PreparedBase, BaseRelease, Updater, UpdaterDeps, RequestExecutor, UpdateRequest, Cache} from './update-updater-types' */
/** @import {InstallTarget} from './update-types' */
/** @import {UpdateInfoAndProvider, DownloadUpdateOptions} from 'electron-updater/out/AppUpdater' */

const path = require('path');
const fs = require('fs');
const { renameWithRetry, safeRemove } = require('../shared/fs-safe');
const { EventEmitter } = require('events');
const { aborted } = require('node:util');
const { errorCode, errorMessage } = require('./download-error');
const { app } = require('electron');
const checksumHelpers = require('./update-checksum');

const requestFailures = new WeakMap();
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 2 * 60 * 60_000;
/** @typedef {{ path: string, stat: string | null }} CachedFile */
/** @typedef {{ stat: string | null, result: PreparedBase, sources?: CachedFile[], pendingInfo?: CachedFile }} CheckedBase */
/** @type {Map<string, CheckedBase>} */
const checkedBases = new Map();
/** @type {Map<string, Promise<PreparedBase>>} */
const preparingBases = new Map();

/** @typedef {Pick<typeof checksumHelpers, 'cancelledError' | 'readAssetChecksum' | 'sha512HexOfFile' | 'fullInstallerPath'> & Pick<UpdaterDeps, 'resolveCurrentRelease'>} BaseHelpers */
/** @type {BaseHelpers} */
let differentialBaseHelpers = checksumHelpers;

/** @param {BaseHelpers} helpers */
function setDifferentialBaseHelpers(helpers) {
  differentialBaseHelpers = helpers;
}

/** @param {string} file */
async function removeBlockmap(file) {
  try { await fs.promises.unlink(file); } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

/**
 * @param {UpdateInfoAndProvider | null} source
 * @param {DeltaTarget | undefined} target
 */
function assertConfirmedTarget(source, target) {
  /** @param {string | undefined} value */
  const exactVersion = value => value?.trim().replace(/^v/i, '');
  const version = exactVersion(target?.tag || target?.latest || target?.version);
  if (!target || !version || exactVersion(source?.info?.version) !== version) {
    throw Object.assign(new Error('更新信息已变化，请重新检查更新。'), { code: 'release-changed' });
  }
  // Use the pinned library's own architecture selection, just like NsisUpdater.
  const { findFile } = require('electron-updater/out/providers/Provider');
  const file = source?.provider && findFile(source.provider.resolveFiles(source.info), 'exe');
  const expected = new URL(target.assetUrl);
  // Signed URLs and cache busters may vary, but neither origin nor path may change.
  const actualPath = file && decodeURIComponent(file.url.pathname);
  if (!file || file.packageInfo || file.url.origin !== expected.origin
    || actualPath !== decodeURIComponent(expected.pathname) || path.posix.basename(actualPath) !== target.assetName) {
    throw Object.assign(new Error('安装包与已确认的版本不一致，请重新检查更新。'), { code: 'asset-changed' });
  }
}

/**
 * electron-updater 6.8.11 returns true when its differential path failed.
 * @param {import('./update-updater-types').PublicConstructor} NsisUpdater
 */
function strictNsisUpdaterClass(NsisUpdater) {
  const PinnedUpdater = /** @type {import('./update-updater-types').PinnedConstructor} */ (NsisUpdater);
  return class StrictNsisUpdater extends PinnedUpdater {
    /** @param {DownloadUpdateOptions} options */
    async doDownloadUpdate(options) {
      // Bind again at the actual library boundary, before a cache or transfer
      // can be selected from its mutable updateInfoAndProvider field.
      assertConfirmedTarget(options.updateInfoAndProvider, this.confirmedDownloadTarget);
      const helper = await this.getOrCreateDownloadHelper();
      // A valid pending installer bypasses differentialDownloadInstaller, but
      // 6.8.11 would still promote its anonymous map in executeDownload.done().
      await removeBlockmap(path.join(helper.cacheDirForPendingUpdate, 'current.blockmap'));
      await removeBlockmap(path.join(helper.cacheDir, 'current.blockmap'));
      return super.doDownloadUpdate({
        ...options, disableWebInstaller: true, disableDifferentialDownload: false,
      });
    }

    /** @param {Parameters<Updater['differentialDownloadInstaller']>} args */
    async differentialDownloadInstaller(...args) {
      const helper = await this.getOrCreateDownloadHelper();
      // 6.8.11 promotes the new map as soon as download finishes, before NSIS
      // replaces installer.exe. Always fetch the old release's map for our
      // verified base, and prevent that premature promotion on this channel.
      await removeBlockmap(path.join(helper.cacheDir, 'current.blockmap'));
      try {
        const needsFullDownload = await super.differentialDownloadInstaller(...args);
        if (needsFullDownload) {
          // 6.8.11 swallows differential errors to select its full-file fallback.
          // Preserve the request's actionable error without enabling fallback.
          const failure = this.httpExecutor && requestFailures.get(this.httpExecutor);
          if (failure) throw failure;
          throw Object.assign(new Error('增量更新失败，已停止下载。请重新选择完整下载。'), {
            code: 'ERR_UPDATER_DIFFERENTIAL_FAILED',
          });
        }
        return false;
      } finally {
        await removeBlockmap(path.join(helper.cacheDirForPendingUpdate, 'current.blockmap'));
      }
    }
  };
}

/** @param {UpdaterDeps} deps */
function getStrictUpdater(deps) {
  // The library single-flights checks/downloads inside each updater. A stopped
  // operation must not donate a late GitHub result to a new CNB confirmation.
  const updater = deps.autoUpdater ?? new (strictNsisUpdaterClass(require('electron-updater').NsisUpdater))();
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.disableWebInstaller = true;
  updater.disableDifferentialDownload = false;
  return updater;
}

/**
 * @typedef {{ request: UpdateRequest, response?: import('node:http').IncomingMessage, cleanup(): void }} ActiveRequest
 */
/**
 * Verify the requested interval against the server's range and declared
 * payload length before streaming any bytes to the differential downloader.
 * @param {RegExpExecArray} range
 * @param {import('node:http').IncomingMessage} response
 */
function expectedRangeBytes(range, response) {
  const header = response.headers?.['content-range'];
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(Array.isArray(header) ? header[0] : header || '');
  if (response.statusCode !== 206 || !match) return;
  const start = Number(range[1]);
  const end = Number(range[2]);
  const total = Number(match[3]);
  if (![start, end, total].every(Number.isSafeInteger) || end < start || end >= total) return;
  if (Number(match[1]) !== start || Number(match[2]) !== end) return;
  const length = end - start + 1;
  const value = response.headers?.['content-length'];
  const declared = Array.isArray(value) ? value[0] : value;
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) !== length)) return;
  return length;
}

/**
 * Cancel requests and enforce budgets without Electron's absent socket event.
 * @param {RequestExecutor | undefined} executor
 * @param {AbortSignal} signal
 * @param {UpdaterDeps} deps
 */
function bindUpdaterRequests(executor, signal, deps = {}) {
  if (!executor?.createRequest) return () => {};
  const createRequest = executor.createRequest;
  const setTimer = deps.requestSetTimeout || setTimeout;
  const clearTimer = deps.requestClearTimeout || clearTimeout;
  /** @type {Set<ActiveRequest>} */
  const active = new Set();
  requestFailures.delete(executor);
  const cancelledError = () => Object.assign(new Error('下载已取消'), { name: 'AbortError' });
  /** @param {UpdateRequest} request @param {Error} [error] */
  const stop = (request, error) => {
    if (request.abort) request.abort();
    else request.destroy?.(error);
  };
  /** @param {ActiveRequest} entry @param {Error} error */
  const fail = (entry, error) => {
    // The request error listener owns cleanup and preserves the reason for
    // 6.8.11, which otherwise hides it behind its full-download fallback.
    entry.request.emit('error', error);
    stop(entry.request, error);
  };
  const abort = () => {
    for (const entry of [...active]) fail(entry, cancelledError());
  };
  executor.createRequest = function (options, callback) {
    if (signal.aborted) {
      // The pinned downloader may call from its 100-range delay, outside a
      // Promise executor. Return the small request API it uses, then reject
      // asynchronously after addErrorAndTimeoutHandlers has attached listeners.
      const request = Object.assign(new EventEmitter(), { end() {}, abort() {} });
      queueMicrotask(() => request.emit('error', cancelledError()));
      return request;
    }
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    /** @type {number | undefined} */
    let expectedBytes;
    let receivedBytes = 0;
    const cleanup = () => {
      if (!active.delete(entry)) return;
      clearTimer(timer);
      entry.response?.removeListener('data', onData);
    };
    /** @param {number} ms */
    const arm = (ms) => {
      clearTimer(timer);
      timer = setTimer(() => {
        const error = Object.assign(new Error(ms === 20_000 ? '连接超时，请检查网络后重试。' : '下载超时，请检查网络后重试。'), { code: 'ETIMEDOUT' });
        fail(entry, error);
      }, ms);
    };
    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      receivedBytes += chunk.length;
      if (expectedBytes !== undefined && receivedBytes > expectedBytes) {
        entry.response?.unpipe?.();
        const error = Object.assign(new Error('增量下载数据异常，请选择完整下载。'), { code: 'ERR_UPDATER_INVALID_RANGE' });
        fail(entry, error);
        return;
      }
      if (chunk.length > 0) arm(45_000);
    };
    const request = createRequest.call(this, options, (response) => {
      // Electron can deliver a queued response after abort or timeout.
      // A retired request must never feed bytes into the next attempt.
      if (!active.has(entry)) {
        response.destroy?.();
        return;
      }
      entry.response = response;
      response.once('end', () => {
        if (active.has(entry) && expectedBytes !== undefined && receivedBytes !== expectedBytes) {
          fail(entry, Object.assign(new Error('增量下载数据不完整，请选择完整下载。'), {
            code: 'ERR_UPDATER_INVALID_RANGE',
          }));
          return;
        }
        cleanup();
      });
      response.once('error', cleanup);
      response.once('aborted', cleanup);
      const range = /^bytes=(\d+)-(\d+)$/.exec(String(options.headers?.range ?? ''));
      if (response.statusCode && response.statusCode >= 400) {
        const { createHttpError } = require('builder-util-runtime');
        fail(entry, createHttpError(response));
        return;
      }
      if (range) {
        expectedBytes = expectedRangeBytes(range, response);
        if (expectedBytes === undefined) {
          const error = Object.assign(new Error('增量下载数据不一致，请选择完整下载。'), { code: 'ERR_UPDATER_INVALID_RANGE' });
          fail(entry, error);
          return;
        }
      }
      arm(45_000);
      response.on('data', onData);
      callback(response);
    });
    /** @type {ActiveRequest} */
    const entry = { request, cleanup };
    active.add(entry);
    // Electron closes the writable request before the response arrives.
    // Only abort/error or the response's terminal events clear its watchdog.
    request.once('error', (/** @type {Error} */ error) => {
      if (!active.has(entry)) return;
      requestFailures.set(executor, error);
      cleanup();
      entry.response?.destroy?.(error);
    });
    request.once('abort', cleanup);
    arm(20_000);
    return request;
  };
  signal.addEventListener('abort', abort, { once: true });
  return () => {
    signal.removeEventListener('abort', abort);
    // Error statuses can reject the downloader before their body ends.
    for (const entry of [...active]) {
      entry.cleanup();
      entry.response?.destroy?.();
      stop(entry.request);
    }
    requestFailures.delete(executor);
    executor.createRequest = createRequest;
  };
}

/** @param {DeltaTarget} info */
function feedFor(info) {
  // Both providers serve latest.yml and its assets in this exact directory.
  // CNB supports single ranges only; GitHub release assets also use one range.
  return { provider: /** @type {const} */ ('generic'), url: new URL('.', info.updaterMetadataUrl).href, useMultipleRangeRequest: false };
}

/** @param {Updater} autoUpdater */
async function cachedInstallerPath(autoUpdater) {
  // Let the installed app-update.yml and ElectronAppAdapter select the cache.
  // The product display name does not necessarily equal updaterCacheDirName.
  const helper = await autoUpdater.getOrCreateDownloadHelper();
  if (!helper?.cacheDir) throw new Error('updater cache unavailable');
  const { CURRENT_APP_INSTALLER_FILE_NAME } = require('builder-util-runtime');
  return path.join(helper.cacheDir, CURRENT_APP_INSTALLER_FILE_NAME);
}

/** @param {string} file */
function installerStat(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error('本地安装包缓存无效，请重新检查更新。');
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/**
 * @typedef {{installer: string, expected: string, key: string, release: BaseRelease, sizeMatches(file: string): boolean,
 *   helpers: BaseHelpers, signal?: AbortSignal, checkCancelled(): void }} BaseVerification
 * @param {BaseVerification & { source: CachedFile }} params
 * @returns {Promise<PreparedBase | null>}
 */
async function stageVerifiedBaseCandidate({ source, installer, expected, key, release, sizeMatches, helpers, signal, checkCancelled }) {
  if (!source.stat || !sizeMatches(source.path)) return null;
  await fs.promises.mkdir(path.dirname(installer), { recursive: true });
  checkCancelled();
  const staged = `${installer}.preparing-${process.pid}`;
  try {
    await fs.promises.copyFile(source.path, staged);
    checkCancelled();
    const before = installerStat(staged);
    if (await helpers.sha512HexOfFile(staged, signal) !== expected) return null;
    checkCancelled();
    if (!before || before !== installerStat(staged)) throw new Error('本地安装包已变化，请重新检查更新');
    await renameWithRetry(staged, installer);
    const recovered = installerStat(installer);
    // Rename can update ctime, but must preserve the verified inode/size/mtime.
    if (recovered?.split(':').slice(0, 4).join(':') !== before.split(':').slice(0, 4).join(':')) {
      throw new Error('安装包缓存已变化，请重新检查更新');
    }
    await removeBlockmap(path.join(path.dirname(installer), 'current.blockmap'));
    const result = { ok: /** @type {const} */ (true), blockmapUrl: release.blockmapUrl };
    checkedBases.set(key, { stat: recovered, result });
    return result;
  } finally {
    // Best-effort only: a leftover staging file must not mask a
    // successful recovery commit, and ENOENT is the common case.
    await safeRemove(staged);
  }
}

/**
 * @param {Cache} helper
 * @param {BaseRelease} release
 * @param {() => void} checkCancelled
 */
async function resolvePendingBaseSource(helper, release, checkCancelled) {
  const pendingInfoPath = helper.getUpdateInfoFile?.();
  const pendingInfo = pendingInfoPath ? { path: pendingInfoPath, stat: installerStat(pendingInfoPath) } : undefined;
  if (!pendingInfo?.stat) return { pendingInfo, source: null };
  const pending = JSON.parse(await fs.promises.readFile(pendingInfo.path, 'utf8'));
  checkCancelled();
  // Only this exact running release may be recovered. A future installer
  // waiting in pending is not the currently installed differential base.
  if (pending.fileName !== release.assetName || path.basename(pending.fileName) !== pending.fileName) {
    return { pendingInfo, source: null };
  }
  const file = path.join(helper.cacheDirForPendingUpdate, pending.fileName);
  return { pendingInfo, source: { path: file, stat: installerStat(file) } };
}

/**
 * @param {BaseVerification & {stat: string | null}} params
 * @returns {Promise<PreparedBase | null>}
 */
async function verifyExistingCachedBase({ stat, installer, sizeMatches, helpers, signal, checkCancelled, expected, key, release }) {
  if (!stat || !sizeMatches(installer)) return null;
  const before = installerStat(installer);
  const matches = await helpers.sha512HexOfFile(installer, signal) === expected;
  checkCancelled();
  if (before !== installerStat(installer)) throw new Error('安装包缓存已变化，请重新检查更新');
  if (!matches) return null;
  const result = { ok: /** @type {const} */ (true), blockmapUrl: release.blockmapUrl };
  checkedBases.set(key, { stat: before, result });
  return result;
}

/**
 * @param {{autoUpdater: Updater, info: InstallTarget, deps: UpdaterDeps, installer: string, version: string, key: string,
 *   stat: string | null, helpers: BaseHelpers, signal?: AbortSignal, checkCancelled(): void}} params
 * @returns {Promise<PreparedBase>}
 */
async function prepareDifferentialBaseUncached({ autoUpdater, info, deps, installer, version, key, stat, helpers, signal, checkCancelled }) {
  const resolveRelease = deps.resolveCurrentRelease || helpers.resolveCurrentRelease;
  if (typeof resolveRelease !== 'function') {
    return { ok: false, reason: 'missing-base-release', message: `当前版本 v${version} 没有可用于增量更新的基础安装包，请选择完整下载。` };
  }
  const release = await resolveRelease(info.route || 'github', `v${version}`, { installedVersion: version, signal });
  checkCancelled();
  if (!release?.assetName || !release.checksumUrl || !release.blockmapUrl
    || String(release.tag || '').replace(/^v/i, '') !== version) {
    return { ok: false, reason: 'missing-base-release', message: `当前版本 v${version} 没有可用于增量更新的基础安装包，请选择完整下载。` };
  }
  const expected = await helpers.readAssetChecksum(release.assetName, release.checksumUrl, { signal });
  checkCancelled();
  /** @param {string} file */
  const sizeMatches = (file) => !release.assetSize || fs.statSync(file).size === release.assetSize;
  const existingResult = await verifyExistingCachedBase({
    stat, installer, sizeMatches, helpers, signal, checkCancelled, expected, key, release,
  });
  if (existingResult) return existingResult;
  // Whole downloads already live here. NSIS may finish successfully even
  // when its best-effort cache copy fails. Do not overwrite the current base
  // until a new process actually runs that downloaded version.
  const full = helpers.fullInstallerPath(release, { userDataDir: autoUpdater.app.userDataPath });
  const sources = [{ path: full, stat: installerStat(full) }];
  const helper = await autoUpdater.getOrCreateDownloadHelper();
  checkCancelled();
  let pendingInfo;
  for (let index = 0; index < 2; index++) {
    if (index === 1) {
      const pending = await resolvePendingBaseSource(helper, release, checkCancelled);
      pendingInfo = pending.pendingInfo;
      if (!pending.source) break;
      sources.push(pending.source);
    }
    const stagedResult = await stageVerifiedBaseCandidate({
      source: sources[index], installer, expected, key, release, sizeMatches, helpers, signal, checkCancelled,
    });
    if (stagedResult) return stagedResult;
  }
  const mismatch = Boolean(stat || sources.some(source => source.stat));
  /** @type {DeltaError} */
  const failure = {
    ok: false,
    reason: mismatch ? 'base-installer-mismatch' : 'missing-cached-installer',
    message: mismatch ? `本地缓存与当前版本 v${version} 不一致，请选择完整下载。`
      : '未找到当前版本的安装包缓存，请选择完整下载。',
  };
  checkedBases.set(key, { stat, sources, pendingInfo, result: failure });
  return failure;
}

/**
 * Recover only a verified installer for the version that is actually running.
 * @param {Updater} autoUpdater
 * @param {InstallTarget} info
 * @param {UpdaterDeps} [deps]
 * @returns {Promise<PreparedBase>}
 */
async function prepareDifferentialBase(autoUpdater, info, deps = {}) {
  const helpers = differentialBaseHelpers;
  const { signal } = deps;
  const checkCancelled = () => { if (signal?.aborted) throw helpers.cancelledError(); };
  checkCancelled();
  const installer = await cachedInstallerPath(autoUpdater);
  const version = String(autoUpdater.app?.version || '').trim().replace(/^v/i, '');
  if (!version) throw new Error('无法读取当前版本，请重启 Wisle 后重试。');
  const key = `${info.route || 'github'}:${version}:${installer}`;
  const stat = installerStat(installer);
  const checked = checkedBases.get(key);
  if (checked && checked.stat === stat
    && (!checked.sources || checked.sources.every(source => installerStat(source.path) === source.stat))
    && (!checked.pendingInfo || installerStat(checked.pendingInfo.path) === checked.pendingInfo.stat)) return checked.result;
  const inFlight = preparingBases.get(key);
  if (inFlight) return inFlight;
  deps.onBasePreparation?.();
  const pending = prepareDifferentialBaseUncached({
    autoUpdater, info, deps, installer, version, key, stat, helpers, signal, checkCancelled,
  });
  preparingBases.set(key, pending);
  try { return await pending; } finally { preparingBases.delete(key); }
}

/**
 * @param {InstallTarget} info
 * @returns {info is DeltaTarget}
 */
function supportsDelta(info) {
  return Boolean(info?.assetUrl && /\.exe$/i.test(info.assetName) && info.checksumUrl && info.blockmapUrl && info.updaterMetadataUrl);
}

/**
 * @param {InstallTarget} info
 * @param {UpdaterDeps} [deps]
 * @returns {Promise<DeltaError | {ok: true, autoUpdater: Updater, target: DeltaTarget, blockmapUrl?: string}>}
 */
async function differentialAvailability(info, deps = {}) {
  if (!(deps.isPackaged ?? app?.isPackaged)) {
    return { ok: false, reason: 'not-packaged', message: '当前运行方式不支持增量更新，请选择完整下载。' };
  }
  if ((deps.platform || process.platform) !== 'win32') {
    return { ok: false, reason: 'not-windows', message: '当前平台仅支持完整下载。' };
  }
  if (!supportsDelta(info)) {
    return { ok: false, reason: 'missing-delta-metadata', message: '此版本未提供增量更新所需文件，请选择完整下载。' };
  }
  try {
    const autoUpdater = getStrictUpdater(deps);
    const prepared = await (deps.prepareDifferentialBase || prepareDifferentialBase)(autoUpdater, info, deps);
    if (!prepared.ok) return prepared;
    return { ok: true, autoUpdater, target: info, blockmapUrl: prepared.blockmapUrl };
  } catch (error) {
    if (deps.signal?.aborted) return cancelledDownload();
    return { ok: false, reason: errorCode(error) || 'updater-config-unavailable',
      message: '无法准备增量更新缓存，请选择完整下载。', detail: errorMessage(error) };
  }
}

/**
 * Parse the differential downloader's own report line
 * ("Full: 636 MB, To download: 44 MB (7%)") for the real download share.
 * A pending verified installer can also be reused without any transfer.
 */
function makeDifferentialTracker() {
  /** @type {number | null} */
  let downloadPercent = null;
  return {
    get differential() { return downloadPercent !== null; },
    get downloadPercent() { return downloadPercent; },
    /** @param {unknown} message */
    log(message) {
      const match = /To download:\s*[\d.,]+\s*\w+\s*\((\d+)%\)/.exec(String(message));
      if (match) downloadPercent = Number.parseInt(match[1], 10);
    },
    finish() { return { differential: downloadPercent !== null, downloadPercent }; },
  };
}

/**
 * Logger shim: forwards updater internals to the tracker so the real
 * differential percentage is observable without depending on event shapes.
 * @param {ReturnType<typeof makeDifferentialTracker>} tracker
 * @param {UpdaterDeps['logger']} sink
 * @returns {import('electron-updater/out/types').Logger}
 */
function makeLogger(tracker, sink) {
  return {
    info: (m) => { tracker.log(m); sink?.info?.(m); },
    warn: (m) => { sink?.warn?.(m); },
    error: (m) => { sink?.error?.(m); },
    debug: () => {},
  };
}

function cancelledDownload() {
  return { ok: /** @type {const} */ (false), reason: 'cancelled', message: '下载已取消' };
}

/** @param {import('builder-util-runtime').ProgressInfo} progress */
function transferProgress(progress) {
  const percent = Math.max(0, Math.min(99, Math.round(progress.percent) || 0));
  /** @type {import('./update-download').TransferProgress} */
  const metrics = { phase: 'download', percent, differential: true };
  for (const key of /** @type {const} */ (['transferred', 'total', 'bytesPerSecond'])) {
    const value = progress[key];
    if (Number.isFinite(value) && value >= 0) metrics[key === 'transferred' ? 'received' : key] = value;
  }
  return metrics;
}

/**
 * Only the transfer accepts a token. Keep the binding until the library has
 * cleaned its pending directory, including after an abort or a range failure.
 * @param {Updater} updater
 * @param {DeltaTarget} target
 * @param {AbortSignal} signal
 * @param {UpdaterDeps} deps
 * @param {string} [baseMap]
 */
async function transferConfirmedInstaller(updater, target, signal, deps, baseMap) {
  const { provider } = updater.updateInfoAndProvider;
  const originalMaps = provider.getBlockMapFiles;
  const CancellationToken = deps.CancellationToken ?? require('builder-util-runtime').CancellationToken;
  const token = new CancellationToken();
  const cancel = () => {
    try {
      token.cancel();
    } catch {
      // Ignore errors from an already-settled cancellation token.
    }
  };
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (baseMap) {
      // The verified base can have a different product name or release directory.
      provider.getBlockMapFiles = () => [new URL(baseMap), new URL(target.blockmapUrl)];
    }
    updater.confirmedDownloadTarget = target;
    return await updater.downloadUpdate(token);
  } finally {
    signal.removeEventListener('abort', cancel);
    updater.confirmedDownloadTarget = undefined;
    if (baseMap) provider.getBlockMapFiles = originalMaps;
  }
}

/**
 * @param {Updater} updater
 * @param {DeltaTarget} target
 * @param {AbortSignal} signal
 * @param {UpdaterDeps} deps
 * @param {import('./update-download').ProgressHandler | undefined} onProgress
 * @param {string} [baseMap]
 * @returns {Promise<DeltaResult>}
 */
async function downloadConfirmedUpdate(updater, target, signal, deps, onProgress, baseMap) {
  const tracker = makeDifferentialTracker();
  const releaseRequests = bindUpdaterRequests(updater.httpExecutor, signal, deps);
  /** @param {import('builder-util-runtime').ProgressInfo} progress */
  const progressListener = progress => onProgress?.(transferProgress(progress));
  // EventEmitter requires an error listener. The rejected promise carries the failure.
  const errorListener = () => {};
  try {
    updater.setFeedURL(feedFor(target));
    updater.logger = makeLogger(tracker, deps.logger);
    updater.on('download-progress', progressListener);
    updater.on('error', errorListener);
    const checking = updater.checkForUpdates();
    // Bound requests settle as their sockets close. A detached metadata
    // check without an executor can be discarded on abort.
    const check = updater.httpExecutor?.createRequest
      ? await checking : await Promise.race([checking, aborted(signal, checking)]);
    signal.throwIfAborted();
    const info = check?.updateInfo;
    if (!info?.version) return { ok: false, reason: 'no-update-in-manifest' };
    // Verify the returned manifest and the mutable source the library will read.
    const source = updater.updateInfoAndProvider;
    assertConfirmedTarget({ ...source, info }, target);
    assertConfirmedTarget(source, target);
    const downloaded = await transferConfirmedInstaller(updater, target, signal, deps, baseMap);
    signal.throwIfAborted();
    const installer = downloaded.find(file => /\.exe$/i.test(file));
    if (!installer) return { ok: false, reason: 'missing-downloaded-installer' };
    return { ok: true, installer, ...tracker.finish(), version: info.version };
  } finally {
    releaseRequests();
    updater.removeListener('download-progress', progressListener);
    updater.removeListener('error', errorListener);
  }
}

/**
 * One deadline covers cache preparation, manifest lookup and transfer.
 * Installation still belongs to the protected commit in update.js.
 * @param {{ expectedCheck: InstallTarget, signal?: AbortSignal, timeoutMs?: number }} args
 * @param {import('./update-download').ProgressHandler} [onProgress]
 * @param {UpdaterDeps} [deps]
 * @returns {Promise<DeltaResult>}
 */
async function downloadLatestViaUpdater({ timeoutMs, expectedCheck, signal }, onProgress, deps = {}) {
  if (signal?.aborted) return cancelledDownload();
  const budget = Math.max(1_000, timeoutMs || DEFAULT_DOWNLOAD_TIMEOUT_MS);
  const deadline = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timeout = new Error('下载超时，请检查网络后重试。');
  const timer = (deps.setTimeout ?? setTimeout)(() => deadline.abort(timeout), budget);
  try {
    const available = await differentialAvailability(expectedCheck, { ...deps, signal: requestSignal });
    requestSignal.throwIfAborted();
    if (!available.ok) return available;
    return await downloadConfirmedUpdate(available.autoUpdater, available.target, requestSignal, deps, onProgress, available.blockmapUrl);
  } catch (error) {
    if (requestSignal.reason === timeout) {
      return { ok: false, reason: 'timeout', message: timeout.message, detail: `${Math.round(budget / 60_000)} min` };
    }
    if (requestSignal.aborted) return cancelledDownload();
    return { ok: false, reason: errorCode(error) || 'updater-error', message: '增量下载已停止，请选择完整下载。', detail: errorMessage(error) };
  } finally {
    (deps.clearTimeout ?? clearTimeout)(timer);
  }
}

module.exports = {
  downloadLatestViaUpdater,
  differentialAvailability,
  strictNsisUpdaterClass,
  cachedInstallerPath,
  prepareDifferentialBase,
  makeDifferentialTracker,
  setDifferentialBaseHelpers,
};
