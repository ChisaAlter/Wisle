'use strict';

// The single owner of update state and of the one download/install job
// (service.test.js and service.property.test.js). The launcher, desktop settings, tray and
// the update center overlay render `snapshot()` and send `command()` here.
// Every network, file and installer effect is injected so the state machine
// runs under `node --test`.

const fs = require('fs');
const path = require('path');
const { atomicWriteFileSync, renameWithRetry, safeRemoveSync } = require('../../shared/fs-safe');
const { sanitizeDownloadFilename } = require('../download-path');

const STATE_FILE = 'update-center.json';
const AUTO_FIRST_CHECK_MS = 60_000;
const AUTO_INTERVAL_MS = 6 * 60 * 60_000;
const AUTO_RETRY_MS = 15 * 60_000;
// Delta only pays off when it saves a real share of the full download.
const DELTA_WORTH_RATIO = 0.8;
const PERSIST_INTERVAL_MS = 2000;
const DELTA_INSTALLER_ARGS = ['--updated', '/S', '--force-run'];

const BUSY = new Set(['checking', 'downloading', 'verifying', 'installing']);
const NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH',
  'EHOSTUNREACH', 'ENOTFOUND', 'ERR_PROXY_TUNNEL', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']);

function isNetworkError(error) {
  const code = error?.code || error?.cause?.code;
  if (NETWORK_CODES.has(code) || /^HTTP_ERROR_5\d\d$/.test(String(code || ''))) return true;
  return /超时|中断|timed? ?out|ECONN|ENOTFOUND|net::ERR_|fetch failed|socket/i.test(String(error?.message || ''));
}

function isChecksumMismatch(/** @type {unknown} */ error) {
  return /** @type {any} */ (error)?.code === 'ERR_UPDATER_CHECKSUM_MISMATCH';
}

function installMaintenanceBlocker(/** @type {string | undefined} */ userDataDir) {
  try {
    const importGuard = require('../import-guard');
    if (importGuard.isMaintenanceHeld()) {
      return Object.assign(new Error('Wisle 正在执行维护操作，请完成后再安装更新。'), { code: 'maintenance-in-progress' });
    }
    const { readImportJournal, journalIsBlocked } = require('../data-import');
    if (userDataDir && journalIsBlocked(readImportJournal(userDataDir))) {
      return Object.assign(new Error('数据导入尚未恢复完成，请先完成数据导入恢复后再安装更新。'), { code: 'import-recovery-blocked' });
    }
  } catch { /* Maintenance modules optional in isolated unit tests. */ }
  return null;
}

function readJson(file, fsx = fs) {
  try { return JSON.parse(fsx.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJsonAtomic(file, value, fsx = fs) {
  fsx.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(value, null, 2), { encoding: 'utf8' });
}

function fileSize(file, fsx = fs) {
  try { return fsx.statSync(file).size; } catch { return -1; }
}

/** Release summary (release-source) → the fields a job needs. */
function toTarget(release, route) {
  return {
    version: release.version,
    tag: release.tag || `v${release.version}`,
    route,
    publishedAt: release.publishedAt || '',
    notes: release.notes || '',
    htmlUrl: release.htmlUrl || '',
    assetName: release.assetName || '',
    assetUrl: release.assetUrl || '',
    assetSize: Number(release.assetSize) || 0,
    checksumUrl: release.checksumUrl || '',
    blockmapUrl: release.blockmapUrl || '',
    updaterMetadataUrl: release.updaterMetadataUrl || '',
  };
}

function sameArtifact(a, b) {
  return Boolean(a && b && a.version === b.version && a.assetName === b.assetName);
}

/** @param {any} loaded */
function isClearedState(loaded) {
  return Boolean(loaded && loaded.version === 1
    && loaded.target === null && loaded.plan === null && loaded.job === null);
}

/** @param {unknown} value @returns {'stable' | 'nightly' | ''} */
function normalizeChannel(value) {
  return value === 'stable' || value === 'nightly' ? value : '';
}

/** @param {unknown} version @returns {'stable' | 'nightly'} */
function defaultPackagedChannel(version) {
  const normalized = String(version || '').trim().replace(/^v/i, '').split('+')[0];
  return /^\d+\.\d+\.\d+-[0-9a-z.-]+$/i.test(normalized) ? 'nightly' : 'stable';
}

/** @param {unknown} error @returns {'permission' | 'format' | 'save'} */
function channelSaveFailureReason(error) {
  const code = /** @type {any} */ (error)?.code || /** @type {any} */ (error)?.cause?.code;
  if (code === 'EACCES' || code === 'EPERM') return 'permission';
  if (error instanceof SyntaxError) return 'format';
  return 'save';
}

function createUpdateCenter(deps) {
  const {
    userDataDir,
    currentVersion,
    routes = [],
    getRoute,
    isRouteExplicit = () => false,
    saveRoute = () => {},
    getAutoDownload = () => true,
    saveAutoDownload = () => {},
    getProxy = () => '',
    saveProxy = (/** @type {string} */ _value) => {},
    getPackagedChannel = () => defaultPackagedChannel(typeof currentVersion === 'function' ? currentVersion() : ''),
    getChannel = () => getPackagedChannel(),
    saveChannel = (/** @type {'stable' | 'nightly'} */ _channel) => {},
    resolveRelease,
    planDelta = async () => ({ ok: false, reason: 'unsupported' }),
    readChecksum,
    downloadFile,
    verifyFile,
    downloadDelta = async () => ({ ok: false, reason: 'unsupported' }),
    install,
    compareVersions,
    platform = process.platform,
    fs: fsx = fs,
    sleep,
    now = () => Date.now(),
    timers = { setTimeout, clearTimeout },
    log = () => {},
  } = deps;
  const updatesDir = path.join(userDataDir, 'updates');
  const stateFile = path.join(userDataDir, STATE_FILE);
  const listeners = new Set();
  const channelListeners = new Set();
  const packagedChannel = normalizeChannel(getPackagedChannel()) || 'stable';
  /** @type {'stable' | 'nightly'} */
  let activeChannel = normalizeChannel(getChannel()) || packagedChannel;
  let channelSwitchCount = 0;
  /** @type {Promise<void>} */
  let channelSwitchTail = Promise.resolve();
  let installing = false;

  /** @typedef {{method: string, downloadBytes: number, fullBytes: number}} DownloadPlan */
  /** @typedef {{file: string, expected: string, installerArgs: string[]}} VerifiedInstaller */
  /** @typedef {{offset: number, total: number, validator: string | null, route?: string}} ResumeState */
  /** @typedef {{method: string, expected?: string, userPaused?: boolean, resume?: ResumeState, ready?: VerifiedInstaller}} DownloadJob */
  /** @typedef {{received: number, total: number, bytesPerSecond?: number, etaSeconds?: number | null,
   * resumedFrom?: number, retrying?: {attempt: number, maxAttempts: number} | null}} DownloadProgress */
  // Durable: target, plan and the job (resume state or a verified installer).
  /** @type {{version: number, target: ReturnType<typeof toTarget> | null, plan: DownloadPlan | null, job: DownloadJob | null}} */
  let saved = { version: 1, target: null, plan: null, job: null };
  // Live: what the UI renders.
  const model = { phase: 'idle', checkedAt: 0, progress: /** @type {DownloadProgress | null} */ (null), error: null, explicit: false };
  /** @type {AbortController | null} */
  let controller = null;
  let abortReason = null;
  let running = null;
  let lastPersist = 0;
  let autoTimer = null;
  /** @type {symbol | null} */
  let latestCheck = null;
  let latestInstallVersion = /** @type {symbol | null} */ (null);

  function channelState() {
    return {
      channel: activeChannel,
      packagedChannel,
      changing: channelSwitchCount > 0,
    };
  }

  function emitChannel() {
    const view = channelState();
    for (const listener of channelListeners) {
      try { listener(view); } catch (error) { log(`update-center channel listener failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return view;
  }

  function snapshot() {
    const target = saved.target;
    return {
      phase: model.phase,
      current: currentVersion(),
      channel: activeChannel,
      packagedChannel,
      checkedAt: model.checkedAt,
      route: getRoute(),
      routeExplicit: isRouteExplicit(),
      routes,
      autoDownload: getAutoDownload(),
      proxy: getProxy(),
      target: target ? {
        version: target.version, tag: target.tag, route: target.route, publishedAt: target.publishedAt,
        notes: target.notes, htmlUrl: target.htmlUrl,
      } : null,
      plan: saved.plan ? { ...saved.plan } : null,
      progress: model.progress ? { ...model.progress } : null,
      error: model.error ? { ...model.error } : null,
      explicit: model.explicit,
      userPaused: model.phase === 'paused' && Boolean(saved.job?.userPaused),
      platform,
    };
  }

  function emit() {
    const view = snapshot();
    for (const listener of listeners) {
      try { listener(view); } catch (error) { log(`update-center listener failed: ${error.message}`); }
    }
  }

  function set(patch) {
    Object.assign(model, patch);
    emit();
  }

  function persist(force = true) {
    if (!force && now() - lastPersist < PERSIST_INTERVAL_MS) return;
    lastPersist = now();
    try { writeJsonAtomic(stateFile, saved, fsx); } catch (error) { log(`update-center persist failed: ${error.message}`); }
  }

  function paths(target) {
    const final = path.join(updatesDir, sanitizeDownloadFilename(target.assetName || 'Wisle-Setup.exe'));
    return { final, partial: `${final}.part` };
  }

  /** Only the current job's files stay; earlier installers are removed. */
  function cleanup() {
    if (BUSY.has(model.phase)) return;
    const keep = new Set();
    // A `.part` is resume state only while a paused or failed job still owns it.
    const keepPartial = Boolean(saved.job?.resume) && (model.phase === 'paused' || model.phase === 'error');
    if (saved.target) {
      const { final, partial } = paths(saved.target);
      keep.add(final);
      if (keepPartial) keep.add(partial);
    }
    if (saved.job?.ready?.file) keep.add(saved.job.ready.file);
    let names = [];
    try { names = fsx.readdirSync(updatesDir); } catch { return; }
    for (const name of names) {
      const file = path.join(updatesDir, name);
      if (keep.has(file) || !/\.(exe|dmg|part)$/i.test(name)) continue;
      // In-use files (scanner, indexer) stay for a later sweep — a removal
      // failure must never throw through the state machine.
      if (safeRemoveSync(file).ok) log(`update-center removed ${name}`);
    }
  }

  function discardJob() {
    if (saved.target) {
      const { final, partial } = paths(saved.target);
      for (const file of [partial, final]) {
        // Locked files (scanner, indexer) are left for cleanup(); the job is still dropped.
        safeRemoveSync(file, {
          log: (target, error) => log(`update-center discard failed for ${path.basename(String(target))}: ${error instanceof Error ? error.message : String(error)}`),
        });
      }
    }
    saved.job = null;
  }

  function fail(operation, error, extra = {}) {
    const route = extra.route || getRoute();
    const network = isNetworkError(error);
    const other = routes.map((row) => row.id).find((id) => id !== route);
    set({
      phase: 'error',
      progress: operation === 'download' ? model.progress : null,
      error: {
        operation,
        message: error?.message || String(error),
        code: error?.code || '',
        network,
        suggestRoute: network && other ? other : '',
        canResume: operation === 'download' && Boolean(saved.job?.resume?.total),
      },
    });
    persist();
    if (!model.explicit) scheduleAuto(AUTO_RETRY_MS);
    return snapshot();
  }

  async function makePlan(target) {
    const full = { method: 'full', downloadBytes: target.assetSize, fullBytes: target.assetSize };
    if (platform !== 'win32' || !target.blockmapUrl || !target.updaterMetadataUrl) return full;
    try {
      const delta = await planDelta(target);
      if (delta?.ok && target.assetSize > 0 && delta.downloadBytes < target.assetSize * DELTA_WORTH_RATIO) {
        return { method: 'delta', downloadBytes: delta.downloadBytes, fullBytes: target.assetSize };
      }
      log(`update-center delta not used: ${delta?.ok ? `saves too little (${delta.downloadBytes}/${target.assetSize})` : delta?.reason || 'unavailable'}`);
    } catch (error) {
      log(`update-center delta plan failed: ${error.message}`);
    }
    return full;
  }

  async function resolveWithFallback(tag, isCurrent = () => true) {
    const route = getRoute();
    const channel = activeChannel;
    try {
      return { release: await resolveRelease(route, tag, { channel }), route };
    } catch (error) {
      const other = routes.map((row) => row.id).find((id) => id !== route);
      // A route the user picked stays picked; the default may fall back once.
      if (!isCurrent() || isRouteExplicit() || !other || !isNetworkError(error)) throw Object.assign(error, { route });
      log(`update-center ${route} unreachable (${error.message}); trying ${other}`);
      return { release: await resolveRelease(other, tag, { channel }), route: other };
    }
  }

  // The user's pause is tied to the artifact, not to the presence of a .part file.
  /** @param {ReturnType<typeof toTarget>} target */
  function restoreDownload(target) {
    const { partial } = paths(target);
    const resume = saved.job?.resume;
    const received = resume && resume.total > 0 ? fileSize(partial, fsx) : 0;
    const progress = resume && received > 0 ? { received, total: resume.total } : null;
    if (!progress && saved.job) {
      if (saved.job.userPaused) {
        delete saved.job.resume;
        delete saved.job.ready;
      } else {
        saved.job = null;
      }
      persist();
    }
    return { phase: progress || saved.job?.userPaused ? 'paused' : 'available', progress };
  }

  /** @param {ReturnType<typeof toTarget>} target @param {boolean} manual */
  function publishAvailable(target, manual) {
    set(restoreDownload(target));
    cleanup();
    // A download the user paused stays paused until they resume it.
    if (getAutoDownload() && !saved.job?.userPaused) startDownload({ explicit: manual });
    return snapshot();
  }

  /**
   * @param {Awaited<ReturnType<typeof import('../../launcher/release-source').releaseFor>>} release
   * @param {string} route
   * @param {boolean} manual
   * @param {() => boolean} isCurrent
   */
  async function applyLatestRelease(release, route, manual, isCurrent) {
    if (!release?.version || compareVersions(release.version, currentVersion()) <= 0) {
      discardJob();
      saved.target = null;
      saved.plan = null;
      persist();
      set({ phase: 'current', progress: null });
      cleanup();
      return snapshot();
    }
    const target = toTarget(release, route);
    if (!target.assetUrl || !target.checksumUrl) {
      return fail('check', Object.assign(new Error(`v${target.version} 没有适用于本机的安装包`), { code: 'no-installer' }), { route });
    }
    const same = sameArtifact(saved.target, target);
    const ready = same && saved.job?.ready && fileSize(saved.job.ready.file, fsx) > 0;
    const existingPlan = same ? saved.plan : null;
    const plan = ready || existingPlan ? existingPlan : await makePlan(target);
    if (!isCurrent()) return snapshot();
    if (!same) discardJob();
    saved.target = target;
    saved.plan = plan;
    persist();
    if (ready) {
      if (saved.job?.userPaused) {
        saved.job.userPaused = false;
        persist();
      }
      set({ phase: 'ready', progress: null });
      cleanup();
      return snapshot();
    }
    return publishAvailable(target, manual);
  }

  async function check({ manual = false, replace = false, allowDuringSwitch = false } = {}) {
    if (!allowDuringSwitch && channelSwitchCount > 0) return snapshot();
    // A proxy change may supersede a latest-version check, but not an explicit install.
    if (BUSY.has(model.phase) && !(replace && latestCheck && model.phase === 'checking')) return snapshot();
    const owner = Symbol('latest update check');
    latestCheck = owner;
    const isCurrent = () => latestCheck === owner;
    set({ phase: 'checking', error: null, explicit: manual });
    try {
      const { release, route } = await resolveWithFallback(null, isCurrent);
      if (!isCurrent()) return snapshot();
      model.checkedAt = now();
      return await applyLatestRelease(release, route, manual, isCurrent);
    } catch (error) {
      return isCurrent() ? fail('check', error, { route: error.route }) : snapshot();
    } finally {
      if (isCurrent()) latestCheck = null;
    }
  }

  function onProgress(resumedFrom) {
    return (payload = {}) => {
      if (payload.phase === 'resolve') return;
      const received = Number(payload.received) || 0;
      const total = Number(payload.total) || saved.plan?.downloadBytes || 0;
      const speed = Number(payload.bytesPerSecond) || 0;
      model.progress = {
        received,
        total,
        bytesPerSecond: speed,
        etaSeconds: speed > 0 && total > received ? Math.round((total - received) / speed) : null,
        resumedFrom,
        retrying: payload.retrying === true ? { attempt: payload.attempt, maxAttempts: payload.maxAttempts } : null,
      };
      emit();
      if (saved.job?.resume) persist(false);
    };
  }

  async function runFull(target, signal) {
    const expected = await readChecksum(target.assetName, target.checksumUrl, { signal });
    signal.throwIfAborted();
    const { final, partial } = paths(target);
    fsx.mkdirSync(updatesDir, { recursive: true });
    if (fileSize(final, fsx) > 0) {
      try {
        await verifyFile(final, expected, { signal });
        return { file: final, expected, installerArgs: [] };
      } catch (error) {
        if (signal.aborted || !isChecksumMismatch(error)) throw error;
        safeRemoveSync(final);
      }
    }
    let resume = saved.job?.method === 'full' && saved.job.expected === expected ? saved.job.resume : null;
    const onDisk = fileSize(partial, fsx);
    if (resume && resume.total > 0 && onDisk > 0 && onDisk <= resume.total) {
      resume.offset = onDisk;
      // Another host serves the same bytes under different validators; the
      // final SHA512 decides, so resume without If-Range across routes.
      if (resume.route !== target.route) resume.validator = null;
    } else {
      safeRemoveSync(partial);
      resume = { offset: 0, total: 0, validator: null };
    }
    resume.route = target.route;
    saved.job = { method: 'full', expected, resume };
    persist();
    if (resume.total === 0 || resume.offset < resume.total) {
      await downloadFile(target.assetUrl, partial, onProgress(resume.offset), {
        resume: true, resumeState: resume, keepPartial: true, signal,
      });
    }
    set({ phase: 'verifying' });
    await verifyFile(partial, expected, { signal });
    await renameWithRetry(partial, final, {
      rename: (from, to) => fsx.renameSync(from, to),
      platform,
      sleep,
    });
    return { file: final, expected, installerArgs: [] };
  }

  async function runDelta(target, signal) {
    const outcome = await downloadDelta(target, onProgress(0), { signal });
    if (signal.aborted) throw Object.assign(new Error('下载已取消'), { name: 'AbortError' });
    if (!outcome?.ok) {
      throw Object.assign(new Error(outcome?.message || '增量下载未完成，请选择完整下载。'), { code: outcome?.reason || 'delta-failed' });
    }
    const expected = await readChecksum(target.assetName, target.checksumUrl, { signal });
    set({ phase: 'verifying' });
    await verifyFile(outcome.installer, expected, { signal });
    return { file: outcome.installer, expected, installerArgs: DELTA_INSTALLER_ARGS };
  }

  function startDownload({ full = false, explicit = true, installWhenReady = false } = {}) {
    if (BUSY.has(model.phase) || !saved.target) return snapshot();
    const target = saved.target;
    let method = full ? 'full' : saved.plan?.method || 'full';
    // The checksum request and a delta transfer can both be paused before byte one.
    if (!saved.job || saved.job.method !== method) saved.job = { method };
    saved.job.userPaused = false;
    persist();
    controller = new AbortController();
    abortReason = null;
    const { signal } = controller;
    set({ phase: 'downloading', error: null, explicit });
    running = (async () => {
      try {
        let ready;
        if (method === 'delta') {
          try {
            ready = await runDelta(target, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            // Delta is an optimisation; its failure never needs a user decision.
            log(`update-center delta failed (${error.code || ''} ${error.message}); continuing with the full installer`);
            method = 'full';
            saved.job = { method };
            saved.plan = { method: 'full', downloadBytes: target.assetSize, fullBytes: target.assetSize };
            set({ phase: 'downloading', progress: null });
            ready = await runFull(target, signal);
          }
        } else {
          ready = await runFull(target, signal);
        }
        signal.throwIfAborted();
        saved.job = { method, expected: ready.expected, ready };
        persist();
        set({ phase: 'ready', progress: null });
        cleanup();
        if (installWhenReady) await installNow();
      } catch (error) {
        if (signal.aborted && abortReason === 'pause') {
          if (saved.job) saved.job.userPaused = true;
          persist();
          set({ phase: 'paused' });
        } else if (signal.aborted) {
          discardJob();
          persist();
          set({ phase: 'available', progress: null });
        } else {
          if (isChecksumMismatch(error)) { discardJob(); model.progress = null; }
          fail('download', error, { route: target.route });
        }
      } finally {
        controller = null;
        running = null;
      }
    })();
    return snapshot();
  }

  async function stopActive(reason) {
    if (!controller) return;
    abortReason = reason;
    if (reason === 'pause' && saved.job) {
      saved.job.userPaused = true;
      persist();
    }
    controller.abort();
    await running?.catch(() => { /* The cancelled update operation reports its own failure; wait before starting another. */ });
  }

  /** @param {string} file @param {string[]} installerArgs */
  async function commitInstall(file, installerArgs) {
    set({ phase: 'installing' });
    try {
      const result = await install(saved.target, file, { installerArgs });
      if (result?.launched) return { launched: true, view: snapshot() };
      if (result?.cancelled === true) {
        set({ phase: 'ready', error: null });
        return { launched: false, view: snapshot() };
      }
      if (result?.manualInstall) {
        set({ phase: 'ready', error: { operation: 'install', message: result.message || '', manual: true } });
        return { launched: false, view: snapshot() };
      }
      return { launched: false, view: fail('install', Object.assign(new Error(result?.message || result?.code || '未能启动安装程序，请重试或重新下载安装包。'), { code: result?.code })) };
    } catch (error) {
      return { launched: false, view: fail('install', error) };
    }
  }

  async function installNow() {
    if (model.phase !== 'ready' || !saved.job?.ready || channelSwitchCount > 0 || installing) return snapshot();
    const blocker = installMaintenanceBlocker(userDataDir);
    if (blocker) return fail('install', blocker);
    const { file, expected, installerArgs } = saved.job.ready;
    installing = true;
    let launched = false;
    try {
      set({ phase: 'verifying', error: null });
      try {
        await verifyFile(file, expected, {});
      } catch (error) {
        if (isChecksumMismatch(error)) discardJob();
        return fail('install', error);
      }
      const outcome = await commitInstall(file, installerArgs);
      launched = outcome.launched;
      return outcome.view;
    } finally {
      if (!launched) installing = false;
    }
  }

  async function installVersion(tag) {
    if (BUSY.has(model.phase) || channelSwitchCount > 0) return snapshot();
    const owner = Symbol('install version');
    latestInstallVersion = owner;
    const isCurrent = () => latestInstallVersion === owner;
    set({ phase: 'checking', error: null, explicit: true });
    try {
      let resolved;
      try {
        resolved = await resolveWithFallback(String(tag || ''), isCurrent);
      } catch (error) {
        return isCurrent() ? fail('check', error, { route: error.route }) : snapshot();
      }
      if (!isCurrent()) return snapshot();
      if (!resolved.release?.assetUrl) return fail('check', new Error(`版本 ${tag} 没有适用于本机的安装包`));
      if (!resolved.release?.checksumUrl) return fail('check', new Error(`版本 ${tag} 缺少验证文件，无法安全安装，请稍后重试或前往发布页下载。`));
      const target = toTarget(resolved.release, resolved.route);
      if (!sameArtifact(saved.target, target)) discardJob();
      saved.target = target;
      saved.plan = { method: 'full', downloadBytes: target.assetSize, fullBytes: target.assetSize };
      persist();
      model.phase = 'available';
      return startDownload({ full: true, explicit: true, installWhenReady: true });
    } catch (error) {
      return isCurrent() ? fail('check', error) : snapshot();
    } finally {
      if (isCurrent()) latestInstallVersion = null;
    }
  }

  function scheduleAuto(delay) {
    if (autoTimer) timers.clearTimeout(autoTimer);
    autoTimer = timers.setTimeout(async () => {
      autoTimer = null;
      if (!BUSY.has(model.phase) && channelSwitchCount === 0) {
        await check({ manual: false }).catch(() => { /* check publishes the update failure in model state; automatic polling must remain scheduled. */ });
      }
      if (!autoTimer) scheduleAuto(AUTO_INTERVAL_MS);
    }, delay);
    autoTimer?.unref?.();
  }

  function installingChannelError() {
    return Object.assign(new Error('desktop update: installation is in progress'), {
      code: 'ERR_UPDATE_INSTALLING',
      channelFailureReason: 'apply',
    });
  }

  /** Serialized channel switch matching DSH DesktopUpdateCoordinator.switchChannel. @param {'stable' | 'nightly'} nextChannel */
  function setChannel(nextChannel) {
    if (nextChannel !== 'stable' && nextChannel !== 'nightly') {
      return Promise.reject(new Error('desktop update: unsupported channel'));
    }
    if (installing || model.phase === 'installing') return Promise.reject(installingChannelError());
    channelSwitchCount += 1;
    emitChannel();
    const operation = channelSwitchTail.then(async () => {
      if (installing || model.phase === 'installing') throw installingChannelError();
      if (nextChannel === activeChannel) return 'unchanged';
      try {
        await saveChannel(nextChannel);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        throw Object.assign(failure, { channelFailureReason: channelSaveFailureReason(error) });
      }
      latestCheck = null;
      latestInstallVersion = null;
      await stopActive('cancel');
      discardJob();
      saved.target = null;
      saved.plan = null;
      persist();
      Object.assign(model, { phase: 'idle', progress: null, error: null });
      cleanup();
      activeChannel = nextChannel;
      emitChannel();
      await check({ manual: true, replace: true, allowDuringSwitch: true });
      return 'applied';
    }).then(
      (kind) => {
        channelSwitchCount -= 1;
        return { kind, state: emitChannel() };
      },
      (error) => {
        channelSwitchCount -= 1;
        emitChannel();
        throw error;
      },
    );
    channelSwitchTail = operation.then(() => {}, () => {});
    return operation;
  }

  function restore() {
    const loaded = readJson(stateFile, fsx);
    if (loaded?.version === 1 && loaded.target?.version
        && compareVersions(loaded.target.version, currentVersion()) > 0) {
      saved = { version: 1, target: loaded.target, plan: loaded.plan || null, job: loaded.job || null };
      if (saved.job?.ready && fileSize(saved.job.ready.file, fsx) > 0) {
        if (saved.job.userPaused) {
          saved.job.userPaused = false;
          persist();
        }
        model.phase = 'ready';
      } else {
        Object.assign(model, restoreDownload(loaded.target));
      }
    } else {
      saved = { version: 1, target: null, plan: null, job: null };
      if (loaded !== null && !isClearedState(loaded)) persist();
    }
    cleanup();
  }

  async function applyNetworkChange(/** @type {() => Promise<unknown> | unknown} */ save) {
    await save();
    const wasDownloading = Boolean(controller);
    if (wasDownloading) await stopActive('pause');
    if (wasDownloading && saved.job?.userPaused) { saved.job.userPaused = false; persist(); }
    if (model.phase === 'paused' || model.phase === 'error') model.phase = 'available';
    return check({ manual: true, replace: true });
  }

  const commands = {
    check: () => check({ manual: true }),
    download: () => startDownload({ explicit: true }),
    downloadFull: async () => {
      await stopActive('cancel');
      if (!saved.target) return snapshot();
      if (model.phase === 'error' || model.phase === 'paused') model.phase = 'available';
      return startDownload({ full: true, explicit: true });
    },
    pause: async () => { await stopActive('pause'); return snapshot(); },
    resume: () => {
      if (!saved.target) return snapshot();
      if (model.phase === 'error' || model.phase === 'paused') model.phase = 'available';
      return startDownload({ explicit: true, full: saved.job?.method === 'full' });
    },
    cancel: async () => {
      if (controller) await stopActive('cancel');
      else if (['paused', 'ready', 'error'].includes(model.phase)) {
        discardJob();
        persist();
        set({ phase: saved.target ? 'available' : 'idle', progress: null, error: null });
      }
      return snapshot();
    },
    install: () => installNow(),
    installVersion: (tag) => installVersion(tag),
    setRoute: async (route) => {
      if (!routes.some((row) => row.id === route)) throw new Error(`unknown route ${route}`);
      return applyNetworkChange(() => saveRoute(route));
    },
    setProxy: (/** @type {string} */ value) => applyNetworkChange(() => saveProxy(value)),
    setAutoDownload: async (enabled) => {
      await saveAutoDownload(enabled === true);
      if (enabled === true && model.phase === 'available') return startDownload({ explicit: false });
      emit();
      return snapshot();
    },
    setChannel: (/** @type {'stable' | 'nightly'} */ channel) => setChannel(channel),
  };

  return {
    snapshot,
    channelState,
    setChannel,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeChannel(/** @type {(state: ReturnType<typeof channelState>) => void} */ listener) {
      channelListeners.add(listener);
      return () => channelListeners.delete(listener);
    },
    async command(action, arg) {
      const run = Object.prototype.hasOwnProperty.call(commands, action) ? commands[/** @type {keyof typeof commands} */ (action)] : null;
      if (typeof run !== 'function') throw new Error(`unknown update command ${action}`);
      return run(arg);
    },
    /** Restore the persisted job and start the background schedule. */
    start({ firstCheckMs = AUTO_FIRST_CHECK_MS } = {}) {
      restore();
      emit();
      scheduleAuto(firstCheckMs);
    },
    stop() {
      if (autoTimer) timers.clearTimeout(autoTimer);
      autoTimer = null;
      return stopActive('pause');
    },
    // Tests.
    _internals: { paths, isNetworkError, DELTA_WORTH_RATIO },
  };
}

module.exports = { createUpdateCenter };
