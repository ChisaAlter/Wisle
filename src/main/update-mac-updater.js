const path = require('path');
const { shell } = require('electron');
const {
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  feedFor,
  bindUpdaterRequests,
  readPackagedFlag,
} = require('./update-updater');

/**
 * @param {any[]} candidates
 * @param {string} arch
 */
function selectMacAsset(candidates, arch) {
  const matchesArch = (/** @type {any} */ asset) => new RegExp(`(?:^|[-_.])${arch}(?:[-_.]|$)`, 'i').test(asset.name);
  return candidates.find(matchesArch)
    || candidates.find((/** @type {any} */ asset) => /(?:^|[-_.])universal(?:[-_.]|$)/i.test(asset.name))
    || candidates.find((/** @type {any} */ asset) => !/(?:^|[-_.])(?:arm64|aarch64|x64|x86_64|ia32)(?:[-_.]|$)/i.test(asset.name))
    || null;
}

/**
 * @param {any[]} list
 * @param {string} arch
 */
function pickMacInstaller(list, arch) {
  const hasMacManifest = list.some((/** @type {any} */ asset) => asset?.name === 'latest-mac.yml'
    && typeof asset.browser_download_url === 'string');
  if (hasMacManifest) {
    const zips = list.filter((/** @type {any} */ asset) => typeof asset?.name === 'string'
      && /\.zip$/i.test(asset.name)
      && !/\.blockmap$/i.test(asset.name)
      && typeof asset.browser_download_url === 'string');
    const zip = selectMacAsset(zips, arch);
    if (zip) return zip;
  }
  const dmgs = list.filter((/** @type {any} */ asset) => typeof asset?.name === 'string'
    && /\.dmg$/i.test(asset.name) && typeof asset.browser_download_url === 'string');
  return selectMacAsset(dmgs, arch);
}

/**
 * @param {any} updateInfoAndProvider
 * @param {any} expectedCheck
 */
function assertConfirmedMacTarget(updateInfoAndProvider, expectedCheck) {
  const info = updateInfoAndProvider?.info;
  const exactVersion = (/** @type {any} */ value) => String(value || '').trim().replace(/^v/i, '');
  const expectedVersion = exactVersion(expectedCheck?.tag || expectedCheck?.latest || expectedCheck?.version);
  if (!expectedVersion || exactVersion(info?.version) !== expectedVersion) {
    throw Object.assign(new Error('更新清单版本已变化，请重新检查更新。'), { code: 'release-changed' });
  }
  const { findFile } = require('electron-updater/out/providers/Provider');
  const provider = updateInfoAndProvider.provider;
  const fileInfo = provider && findFile(provider.resolveFiles(info), 'zip', ['pkg', 'dmg']);
  const basename = fileInfo && path.posix.basename(decodeURIComponent(fileInfo.url.pathname));
  const actualUrl = fileInfo && new URL(fileInfo.url);
  const expectedUrl = expectedCheck?.assetUrl && new URL(expectedCheck.assetUrl);
  const sameAsset = actualUrl && expectedUrl && actualUrl.origin === expectedUrl.origin
    && decodeURIComponent(actualUrl.pathname) === decodeURIComponent(expectedUrl.pathname);
  if (basename !== expectedCheck.assetName || !sameAsset) {
    throw Object.assign(new Error('更新清单安装包与确认的版本不一致，请重新检查更新。'), { code: 'asset-changed' });
  }
}

/** @param {any} deps */
function getMacUpdater(deps) {
  if (deps.autoUpdater) return deps.autoUpdater;
  const { MacUpdater } = require('electron-updater');
  const updater = new MacUpdater();
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  return updater;
}

/** @param {((progress: any) => void) | undefined} onProgress */
function forwardMacProgress(onProgress) {
  return (/** @type {any} */ progress) => {
    if (typeof onProgress !== 'function') return;
    const percent = Math.max(0, Math.min(99, Math.round(Number(progress?.percent) || 0)));
    /** @type {Record<string, number>} */
    const metrics = {};
    for (const [source, target] of [['transferred', 'received'], ['total', 'total'], ['bytesPerSecond', 'bytesPerSecond']]) {
      const value = progress?.[source];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) metrics[target] = value;
    }
    onProgress({ phase: 'download', percent, ...metrics });
  };
}

/**
 * @param {number | undefined} timeoutMs
 * @param {AbortSignal | undefined} signal
 * @param {any} token
 * @param {any} deps
 */
function createMacUpdaterRace(timeoutMs, signal, token, deps) {
  const setTimeoutFn = deps.setTimeout || setTimeout;
  const clearTimeoutFn = deps.clearTimeout || clearTimeout;
  const timeoutSentinel = Symbol('mac-updater-timeout');
  const abortSentinel = Symbol('mac-updater-cancelled');
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let cancelled = false;
  /** @type {any} */
  let timeoutHandle;
  /** @type {(value: any) => void} */
  let resolveAbort = () => {};
  const abortPromise = new Promise((resolve) => { resolveAbort = resolve; });
  const onAbort = () => {
    token.cancel();
    resolveAbort(abortSentinel);
  };
  requestSignal.addEventListener('abort', onAbort, { once: true });
  const timeoutPromise = new Promise((resolve) => {
    timeoutHandle = setTimeoutFn(() => {
      cancelled = true;
      controller.abort();
      try { token.cancel(); } catch { /* ignore */ }
      resolve(timeoutSentinel);
    }, Math.max(1_000, Number(timeoutMs) || DEFAULT_DOWNLOAD_TIMEOUT_MS));
  });
  return {
    requestSignal,
    timeoutSentinel,
    isTimedOut: () => cancelled,
    timeoutOutcome: () => ({
      ok: false,
      reason: 'timeout',
      message: `下载超时（${Math.round((Number(timeoutMs) || DEFAULT_DOWNLOAD_TIMEOUT_MS) / 60_000)} 分钟）`,
    }),
    timed: async (/** @type {Promise<any>} */ pending) => {
      const result = await Promise.race([pending, timeoutPromise, abortPromise]);
      if (result === abortSentinel) throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
      return result;
    },
    dispose: () => {
      requestSignal.removeEventListener('abort', onAbort);
      clearTimeoutFn(timeoutHandle);
    },
  };
}

/**
 * @param {any} expectedCheck
 * @param {AbortSignal | undefined} signal
 * @param {any} deps
 */
function preflightMacDownload(expectedCheck, signal, deps) {
  if (!readPackagedFlag(deps)) {
    return { ok: false, reason: 'not-packaged', message: '源码运行暂不支持 macOS 自动更新。' };
  }
  if (!expectedCheck?.assetUrl || !/\.zip$/i.test(expectedCheck.assetName || '') || !expectedCheck.updaterMetadataUrl) {
    return { ok: false, reason: 'missing-mac-metadata', message: '此版本未提供 macOS 自动更新清单（latest-mac.yml）。' };
  }
  if (signal?.aborted) return { ok: false, reason: 'cancelled', message: '下载已取消' };
  return null;
}

/** @param {any} downloaded */
function findDownloadedMacZip(downloaded) {
  if (!Array.isArray(downloaded)) return '';
  return downloaded.find((file) => typeof file === 'string' && /\.zip$/i.test(file)) || '';
}

/** @param {any} state */
async function cleanupMacSession({ race, autoUpdater, pendingCheck, pendingTransfer, releaseRequests, onProgressEvent, onErrorEvent }) {
  if (race.requestSignal.aborted) {
    if (autoUpdater?.httpExecutor?.createRequest) {
      await pendingCheck?.catch(() => { /* The aborted request owns its error; await metadata cleanup before retry. */ });
    }
    await pendingTransfer?.catch(() => { /* The aborted request owns its error; await transfer cleanup before retry. */ });
  }
  releaseRequests?.(Boolean(pendingTransfer || autoUpdater?.httpExecutor?.createRequest));
  race.dispose();
  try {
    autoUpdater?.removeListener('download-progress', onProgressEvent);
    autoUpdater?.removeListener('error', onErrorEvent);
  } catch { /* listener cleanup must never mask the result */ }
}

/**
 * @param {any} deps
 * @param {any} race
 * @param {any} expectedCheck
 * @param {(progress: any) => void} onProgressEvent
 * @param {() => void} onErrorEvent
 */
function configureMacUpdater(deps, race, expectedCheck, onProgressEvent, onErrorEvent) {
  const autoUpdater = getMacUpdater(deps);
  const releaseRequests = bindUpdaterRequests(autoUpdater.httpExecutor, race.requestSignal, deps);
  const feed = feedFor(expectedCheck);
  if (feed) autoUpdater.setFeedURL(feed);
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('download-progress', onProgressEvent);
  autoUpdater.on('error', onErrorEvent);
  return { autoUpdater, releaseRequests };
}

/**
 * @param {any} state
 * @param {any} expectedCheck
 * @param {AbortSignal | undefined} signal
 * @param {any} token
 */
async function executeMacUpdaterTransfer(state, expectedCheck, signal, token) {
  const { race, autoUpdater } = state;
  state.pendingCheck = autoUpdater.checkForUpdates();
  const check = await race.timed(state.pendingCheck);
  if (check === race.timeoutSentinel) return race.timeoutOutcome();
  const info = check?.updateInfo || check?.updateInfoAndProvider?.info || null;
  if (!info?.version) return { ok: false, reason: 'no-update-in-manifest' };
  assertConfirmedMacTarget({ ...(autoUpdater.updateInfoAndProvider || check.updateInfoAndProvider), info }, expectedCheck);
  if (signal?.aborted) return { ok: false, reason: 'cancelled', message: '下载已取消' };
  state.pendingTransfer = autoUpdater.downloadUpdate(token);
  const downloaded = await race.timed(state.pendingTransfer);
  if (downloaded === race.timeoutSentinel) return race.timeoutOutcome();
  return { ok: true, updater: autoUpdater, installer: findDownloadedMacZip(downloaded), version: String(info.version) };
}

/**
 * Download a signed, notarized macOS ZIP update through electron-updater's
 * MacUpdater using `latest-mac.yml`. Installation (`quitAndInstall`) is
 * coordinated by `commitMacAutoUpdate`.
 *
 * @param {{ timeoutMs?: number, expectedCheck?: any, signal?: AbortSignal }} [args]
 * @param {(progress: any) => void} [onProgress]
 * @param {any} [deps]
 */
async function downloadMacUpdateViaUpdater({ timeoutMs, expectedCheck, signal } = {}, onProgress, deps = {}) {
  const preflightError = preflightMacDownload(expectedCheck, signal, deps);
  if (preflightError) return preflightError;
  const CancellationToken = deps.CancellationToken || require('builder-util-runtime').CancellationToken;
  const token = new CancellationToken();
  const race = createMacUpdaterRace(timeoutMs, signal, token, deps);
  const onProgressEvent = forwardMacProgress(onProgress);
  const onErrorEvent = () => {};
  /** @type {any} */
  const state = { race, onProgressEvent, onErrorEvent };

  try {
    Object.assign(state, configureMacUpdater(deps, race, expectedCheck, onProgressEvent, onErrorEvent));
    return await executeMacUpdaterTransfer(state, expectedCheck, signal, token);
  } catch (error) {
    if (race.isTimedOut()) return race.timeoutOutcome();
    if (signal?.aborted) return { ok: false, reason: 'cancelled', message: '下载已取消' };
    const err = /** @type {any} */ (error);
    return { ok: false, reason: err?.code || 'updater-error', message: err?.message || String(error) };
  } finally {
    await cleanupMacSession(state);
  }
}

/**
 * @param {any} info
 * @param {any} [options]
 */
function isMacAutoUpdate(info, options = {}) {
  return (options.platform || process.platform) === 'darwin'
    && /\.zip$/i.test(info?.assetName || '')
    && Boolean(info?.updaterMetadataUrl);
}

/**
 * Prepare a macOS automated update by downloading via MacUpdater and verifying checksum when available.
 * @param {any} info
 * @param {(progress: any) => void} onProgress
 * @param {any} options
 * @param {{ timeoutMs: number, readAssetChecksum: Function, verifyFileChecksum: Function, cancelledError: Function }} hooks
 */
async function prepareMacAutoUpdate(info, onProgress, options, hooks) {
  let expected = '';
  if (info.checksumUrl) {
    onProgress({ phase: 'resolve', stage: 'checksum' });
    expected = await hooks.readAssetChecksum(info.assetName, info.checksumUrl, {
      signal: options.signal,
      onRetry: (/** @type {any} */ retry) => onProgress({ phase: 'resolve', stage: 'checksum', ...retry }),
    });
  }
  onProgress({ phase: 'download', percent: 0 });
  const outcome = await downloadMacUpdateViaUpdater(
    { timeoutMs: hooks.timeoutMs, expectedCheck: info, signal: options.signal },
    onProgress,
    options.updaterDeps,
  );
  if (!outcome.ok) {
    if (outcome.reason === 'cancelled') throw hooks.cancelledError();
    throw Object.assign(new Error(outcome.message || 'macOS 自动更新下载失败'), {
      code: outcome.reason === 'timeout' ? 'ETIMEDOUT' : outcome.reason,
    });
  }
  const dest = outcome.installer || '';
  if (expected && dest) {
    onProgress({ phase: 'verify' });
    await hooks.verifyFileChecksum(dest, expected, options);
  }
  return { dest, updater: outcome.updater };
}

/**
 * Commit a downloaded macOS ZIP update through `MacUpdater.quitAndInstall()`
 * with caller-side `beforeInstall` and `taskProtection` coordination.
 * @param {any} info
 * @param {string} dest
 * @param {(progress: any) => void} [onProgress]
 * @param {any} [options]
 * @param {any} [extra]
 */
async function commitMacAutoUpdate(info, dest, onProgress, options = {}, extra = {}) {
  const { macUpdater, ...publicExtra } = extra;
  onProgress?.({ phase: 'install', percent: 100 });
  if (typeof options.beforeInstall === 'function') {
    const gate = await options.beforeInstall({ dest });
    if (gate && gate.ok === false) {
      return {
        ...info,
        ...publicExtra,
        launched: false,
        manualInstall: false,
        cancelled: gate.cancelled === true,
        code: gate.code || 'install-gated',
        message: gate.message,
      };
    }
  }
  const commitMac = async () => {
    if (options.signal?.aborted) {
      throw Object.assign(new Error('下载已取消'), { code: 'ERR_UPDATER_CANCELLED', name: 'AbortError' });
    }
    macUpdater.quitAndInstall();
    options.onInstallConfirmed?.();
  };
  const protection = options.taskProtection;
  if (protection && typeof protection.coordinate === 'function') {
    const result = await protection.coordinate('update', {
      terminal: true, preConfirmed: true, force: true, drainTimeoutMs: 10_000, commit: commitMac,
    });
    if (!result.proceeded) {
      return {
        ...info,
        ...publicExtra,
        launched: false,
        manualInstall: false,
        cancelled: true,
        code: result.code || 'cancelled',
        ...(result.code === 'busy' ? { message: '另一个退出或更新操作正在进行，请稍候。' } : {}),
      };
    }
  } else {
    await commitMac();
  }
  return { ...info, ...publicExtra, launched: true, manualInstall: false, updater: true, installer: dest };
}

/**
 * @param {any} info
 * @param {string} dest
 * @param {(progress: any) => void} [onProgress]
 * @param {any} [options]
 * @param {any} [extra]
 * @param {any} [hooks]
 */
async function commitDarwinInstaller(info, dest, onProgress, options = {}, extra = {}, hooks = {}) {
  if (extra.macUpdater) {
    return commitMacAutoUpdate(info, dest, onProgress, {
      ...options,
      onInstallConfirmed: hooks.onInstallConfirmed,
    }, extra);
  }
  if (!/\.dmg$/i.test(info.assetName || dest)) throw new Error('该版本没有适用于 macOS 的安装映像');
  const error = await (options.openPath || shell.openPath)(dest);
  if (error) throw new Error(`无法打开安装映像：${error}`);
  onProgress?.({ phase: 'manual-install', percent: 100 });
  hooks.publishState?.({ phase: 'available', version: info.latest || info.version });
  return {
    ...info,
    ...extra,
    launched: false,
    installer: dest,
    openedInstaller: true,
    manualInstall: true,
    message: '已打开安装映像，请将 Wisle 拖入 Applications 完成更新',
  };
}

module.exports = {
  pickMacInstaller,
  isMacAutoUpdate,
  prepareMacAutoUpdate,
  commitDarwinInstaller,
};
