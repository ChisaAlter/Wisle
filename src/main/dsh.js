const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn, execFile } = require('child_process');
const EventEmitter = require('events');
const { loadConfig, configPath } = require('./config');
const { ensureMagpieRuntime } = require('../shared/launcher-bridges');
const { harnessRoot } = require('./paths');
const { ensurePackagedHarness, harnessArchivePath } = require('./harness-extract');
const { childSpawnEnv, resolveCompileCacheConfig, pruneStaleCompileCaches } = require('../shared/child-spawn-env');
const { awaitLoginShellEnvironment, getCachedLoginShellEnvironment } = require('../shared/login-shell-environment');
const { desktopInstallEnv, desktopInstallToken, mintCaptainCloudControlToken, revokeCaptainCloudControlToken } = require('./desktop-install-control');
const { officeRuntimeEnv } = require('./office-runtime');
const { taskControlToken } = require('./task-protection');
const { platformToken } = require('./platform-session');
const { resolvePnpmEntry } = require('./pnpm-runtime');
const { DesktopHostProcess, resolveDshAnchors, formatHostFailureMessage, formatHostFailureDetail } = require('./desktop-host-process');
const { capDiagnosticDetail, summarizeErrorText } = require('../shared/error-format');
const { missingDesktopForkPackages, missingDesktopForkPackagesAsync } = require('./desktop-fork-probe');
const {
  createHostTransport,
  readyUrlPattern,
  extractTransportExitStatus,
} = require('./dsh-host-transport');
const { connectHost } = require('../shared/host-url');
const { readPin } = require('../shared/harness-upstream');
const { spawnTreeOptions, killProcessTree, sameProcessStartTime } = require('../shared/process-tree');
const { atomicWriteFileSync } = require('../shared/fs-safe');
const { probeHarnessReady, isUnpublishedHarnessNpm } = require('./harness-browser-auth');
const { prepareStartPluginOverlays } = require('./dsh-cloud-v2-desktop');
const {
  resolveKillArgs, pidFileShellContext,
  managedShellStopContext, windowsProcessImageName, windowsProcessStartTime, isSafeWindowsShell,
} = require('./dsh-win-process');

const { setTimeout: sleep } = require('node:timers/promises');
const PORT_SCAN_RANGE = 50;
const LOG_LIMIT = 400;
const YIELD_BUDGET_MS = 8;
const CAPTAIN_HOST_CALLER_ID = 'dsh-whale-host';

/** @param {number} since */
function yieldIfSlow(since) {
  return Date.now() - since >= YIELD_BUDGET_MS
    ? sleep(0)
    : Promise.resolve();
}

const whichCache = new Map();
/** @param {string} cmd @param {NodeJS.ProcessEnv} [env] */
const whichKey = (cmd, env = getCachedLoginShellEnvironment()) => `${process.platform}\0${env.PATH || ''}\0${env.PATHEXT || ''}\0${cmd}`;

/** @param {string} command @param {NodeJS.ProcessEnv} [env] */
function whichCandidates(command, env = getCachedLoginShellEnvironment()) {
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' && !path.extname(command)
    ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : [''];
  return dirs.flatMap((dir) => exts.map((ext) => path.join(dir, `${command}${ext}`)));
}

/** @param {string} command @param {NodeJS.ProcessEnv} [env] */
function whichAll(command, env = getCachedLoginShellEnvironment()) {
  const key = whichKey(command, env);
  if (whichCache.has(key)) return whichCache.get(key);
  const matches = whichCandidates(command, env).filter((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } });
  whichCache.set(key, matches); return matches;
}

/** @param {string} command @param {NodeJS.ProcessEnv} [env] */
async function whichAllAsync(command, env) {
  const resolvedEnv = env || await awaitLoginShellEnvironment();
  const key = whichKey(command, resolvedEnv);
  if (whichCache.has(key)) return whichCache.get(key);
  const stats = await Promise.all(whichCandidates(command, resolvedEnv).map(async (c) => {
    try { return (await fs.promises.stat(c)).isFile() ? c : null; } catch { return null; }
  }));
  const matches = stats.filter(Boolean); whichCache.set(key, matches); return matches;
}

/** @param {Array<string | null | undefined>} candidates */
function firstExisting(candidates) {
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

/** @param {unknown} bin */
function isUsableNode(bin) {
  if (typeof bin !== 'string' || !bin || !fs.existsSync(bin)) return false;
  const normalized = path.normalize(bin);
  if (/electron/i.test(normalized)) return false;
  return !(process.execPath && path.normalize(process.execPath) === normalized);
}

function bundledNodeBin() {
  try {
    const { app } = require('electron');
    if (!app.isPackaged) return null;
    return firstExisting([
      path.join(process.resourcesPath, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
      path.join(process.resourcesPath, 'node.exe'),
      path.join(process.resourcesPath, 'node'),
    ]);
  } catch { return null; }
}

function resolveNodeBin(config) {
  if (isUsableNode(config.nodeBin)) return config.nodeBin;
  const bundled = bundledNodeBin();
  if (isUsableNode(bundled)) return bundled;
  const preferred = firstExisting(['C:\\Program Files\\nodejs\\node.exe', 'C:\\Program Files (x86)\\nodejs\\node.exe']);
  if (preferred) return preferred;
  return whichAll(process.platform === 'win32' ? 'node.exe' : 'node').concat(whichAll('node')).find(isUsableNode) || null;
}

function resolveNpx(nodeBin) {
  if (!nodeBin) return null;
  const dir = path.dirname(nodeBin);
  return firstExisting([path.join(dir, 'npx.cmd'), path.join(dir, 'npx'), path.join(dir, 'npx.exe')]);
}

function resolveDshBin(config) {
  const source = sourceHarnessStatus();
  if (source.present) return source.bin;
  if (config.dshBin && fs.existsSync(config.dshBin)) return config.dshBin;
  const npmGlobal = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'npm', process.platform === 'win32' ? 'dsh.cmd' : 'dsh') : null;
  return firstExisting([whichAll(process.platform === 'win32' ? 'dsh.cmd' : 'dsh')[0] || whichAll('dsh')[0], npmGlobal]);
}

function sourceHarnessStatus() {
  const root = harnessRoot();
  const anchors = resolveDshAnchors(root);
  let archived = false;
  try {
    const { app } = require('electron');
    archived = Boolean(app.isPackaged && fs.existsSync(harnessArchivePath()));
  } catch { /* app not ready */ }
  return {
    root,
    present: anchors.present || archived,
    installed: anchors.installed || archived,
    built: anchors.built || archived,
    bin: anchors.cliBin || path.join(root, 'apps', 'cli', 'src', 'bin.ts'),
  };
}

function execTimed(command, args, timeoutMs = 2500, run = execFile) {
  return new Promise((resolve, reject) => {
    run(command, args, {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout ? String(stdout) : '');
    });
  });
}

function isSelfPid(pid) {
  return pid === process.pid || pid === process.ppid;
}

async function isSafeToKill(pid, runOrContext = execFile, maybeContext = {}) {
  if (!pid || isSelfPid(pid)) return false;
  const { run, context } = resolveKillArgs(runOrContext, maybeContext, execFile);
  if (/** @type {any} */ (context)?.directChild === true) return true;
  const name = (await processImageName(pid, run)).toLowerCase();
  if (!name || name.includes('electron')) return false;
  if (/^(node|dsh)(\.exe)?$/.test(name)) return true;
  if (process.platform === 'win32' && name === 'cmd.exe') {
    return isSafeWindowsShell(pid, run, execTimed, context);
  }
  return false;
}

async function killTree(pid, runOrContext = execFile, maybeContext = {}) {
  const { run, context } = resolveKillArgs(runOrContext, maybeContext, execFile);
  if (!pid || isSelfPid(pid) || (!/** @type {any} */ (context)?.preverifiedGroup && !await isSafeToKill(pid, run, context))) return false;
  try {
    return await killProcessTree(pid, { run });
  } catch (error) {
    const stopError = new Error('无法停止 Wisle 服务，请重试或手动结束进程。');
    stopError.code = 'DSH_STOP_FAILED';
    stopError.cause = error;
    /** @type {any} */ (stopError).detail = `dsh process tree still running (pid ${pid}): ${error.message}`;
    throw stopError;
  }
}

function pidFilePath() {
  try {
    return path.join(path.dirname(configPath()), 'dshd-web.pid');
  } catch {
    return null;
  }
}

/**
 * pid 文件内容统一为 { pid, port, startTime }：port 是该进程监听的端口，
 * startTime 是 OS 报告的进程启动时间，复用同一个 PID 的无关进程无法伪造。
 * 旧格式（只有一个 pid 数字）没有身份证明，解析为 { pid } 后按无法确认处理。
 */
function parsePidFile(raw) {
  const text = String(raw || '').trim();
  if (!text) {
    return null;
  }
  try {
    const entry = JSON.parse(text);
    const pid = Number(entry?.pid);
    if (Number.isInteger(pid) && pid > 0) {
      return {
        pid,
        port: Number.isInteger(entry?.port) && entry.port > 0 ? entry.port : null,
        startTime: typeof entry?.startTime === 'string' ? entry.startTime : '',
        ...(entry?.shell === true ? { shell: true } : {}),
      };
    }
  } catch {
    // fall through to the legacy bare-pid form
  }
  const pid = Number(text);
  return Number.isInteger(pid) && pid > 0 ? { pid, port: null, startTime: '' } : null;
}

/** Accepts the v2 { pid, port, startTime } record, a legacy bare pid, or null. */
function pidFilePid(entry) {
  if (!entry) {
    return null;
  }
  if (typeof entry === 'number') {
    return Number.isInteger(entry) && entry > 0 ? entry : null;
  }
  const pid = Number(entry.pid);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function readPidFile() {
  const file = pidFilePath();
  if (!file || !fs.existsSync(file)) {
    return null;
  }
  try {
    return parsePidFile(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writePidFile(pid, port, startTime, shell = false) {
  const file = pidFilePath();
  if (!file || !pid) {
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify({ pid, port, startTime, ...(shell ? { shell: true } : {}) }), { encoding: 'utf8' });
}

function clearPidFile() {
  const file = pidFilePath();
  if (file && fs.existsSync(file)) {
    try {
      fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }
}

function processAlive(pid) {
  if (!pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Access denied is evidence of a live process, not a successful stop.
    return error.code !== 'ESRCH';
  }
}

async function processImageName(pid, run = execFile) {
  if (process.platform === 'win32') {
    return windowsProcessImageName(pid, run, execFile, execTimed);
  }
  try {
    return (await execTimed('ps', ['-p', String(pid), '-o', 'comm='], 2000, run)).trim();
  } catch {
    return '';
  }
}

/**
 * OS-reported start time of `pid`, rendered the same way at write and
 * compare time so a recycled PID can never masquerade as our leftover.
 * Unreadable or unsupported lookups return '' — callers must treat that as
 * "cannot confirm", never as "different process".
 */
async function processStartTime(pid, run = execFile) {
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close === -1) return '';
      return stat.slice(close + 2).trim().split(/\s+/)[19] || '';
    }
    if (process.platform === 'win32') {
      return await windowsProcessStartTime(pid, run, execFile, execTimed);
    }
    return (await execTimed('ps', ['-p', String(pid), '-o', 'lstart='], 2000, run)).trim();
  } catch {
    return '';
  }
}

function quoteWindowsCommand(command) {
  const value = String(command).trim();
  if (!value) {
    return command;
  }
  if (value.startsWith('"') && value.endsWith('"')) {
    return value;
  }
  if (/[\s&()^<>|]/.test(value)) {
    return `"${value.replace(/"/g, '')}"`;
  }
  return value;
}

/**
 * Spawn plan for the harness child. Windows `.cmd`/`.bat` shims need
 * `shell: true`, and under a shell Node joins the args verbatim — an
 * unquoted path with spaces (overlay files live under `AppData\Roaming\…`)
 * would split into separate tokens, so every whitespace-bearing arg gets the
 * same quoting as the command.
 * @param {string} command
 * @param {string[]} args
 * @param {boolean} [isWin]
 * @returns {{ command: string, args: string[], shell: boolean }}
 */
function harnessSpawnPlan(command, args, isWin = process.platform === 'win32') {
  const needsShell = isWin && /\.(cmd|bat)$/i.test(command);
  if (!needsShell) {
    return { command, args, shell: false };
  }
  return {
    command: quoteWindowsCommand(command),
    args: args.map(quoteWindowsCommand),
    shell: true,
  };
}

function spawnHarness(command, args, options) {
  const plan = harnessSpawnPlan(command, args);
  const child = spawn(plan.command, plan.args, {
    ...options,
    windowsHide: true,
    shell: plan.shell,
    // POSIX group leader so killProcessTree can reach harness descendants.
    ...spawnTreeOptions(),
  });
  // The piped stdin is the harness host's parent lifeline
  // (src/main/parent-lifeline.mjs) plus the internal secret channel (#427):
  // source-launch hosts get the control tokens as `<name> <value>` lines and
  // an end marker, then the pipe stays held open, never ended, so a dead
  // desktop still closes it. A broken pipe must not surface as an unhandled
  // 'error' event here.
  child.stdin?.on('error', () => {});
  return child;
}

function isPortInUse(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (used) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(used);
    };
    socket.setTimeout(400, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Whether this process can actually LISTEN on host:port. Windows reserves
 * dynamic TCP port blocks (Hyper-V / WinNAT, e.g. 2989-3088) that hold no
 * listener: the connect probe above calls such a port "free" while any real
 * bind dies with EACCES. Ports already held by someone also fail here
 * (EADDRINUSE), so a `true` result means "free AND bindable by us".
 */
function bindPortStatus(host, port, timeoutMs = 600) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    let settled = false;
    const done = (status) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      server.removeAllListeners();
      server.close(() => {});
      resolve(status);
    };
    const timer = setTimeout(() => done({ ok: false, errorCode: 'TIMEOUT' }), timeoutMs);
    server.once('error', (error) => done({
      ok: false,
      errorCode: error?.code || 'UNKNOWN',
    }));
    server.once('listening', () => done({ ok: true, errorCode: null }));
    const bindOn = String(host || '').trim().replace(/^\[|\]$/g, '') || undefined;
    try {
      server.listen({ host: bindOn, port });
    } catch {
      done({ ok: false, errorCode: 'UNKNOWN' });
    }
  });
}

function canBindPort(host, port, timeoutMs = 600) {
  return bindPortStatus(host, port, timeoutMs).then((status) => status.ok);
}

function bindFailure(status) {
  const code = status?.errorCode;
  return code && code !== 'EACCES' && code !== 'EADDRINUSE' && code !== 'TIMEOUT';
}

function throwBindFailure(host, port, status) {
  if (!bindFailure(status)) {
    return;
  }
  const error = new Error('无法启动本地服务，请检查端口占用后重试。');
  error.code = status.errorCode;
  /** @type {any} */ (error).detail = `listen ${host || '*'}:${port} (${status.errorCode})`;
  throw error;
}

async function findFreePort(host, startPort, deps = {}) {
  const bindable = deps.bindable || ((bindOn, port) => canBindPort(bindOn, port));
  const bindStatus = deps.bindableStatus || ((bindOn, port) => bindPortStatus(bindOn, port));
  const probeHost = connectHost(host);
  const begin = Number(startPort) || 3080;
  for (let port = begin; port < begin + PORT_SCAN_RANGE; port += 1) {
    if (await isPortInUse(probeHost, port)) {
      continue;
    }
    const status = deps.bindable
      ? { ok: await bindable(host, port), errorCode: null }
      : await bindStatus(host, port);
    throwBindFailure(host, port, status);
    if (status.ok) {
      return port;
    }
  }
  throw new Error('没有可用端口，请关闭占用端口的程序后重试。');
}

async function probePort(host, port) {
  const probeHost = connectHost(host);
  const inUse = await isPortInUse(probeHost, port);
  if (!inUse) {
    return { host: probeHost, port, inUse: false, httpReady: false };
  }
  const baseUrl = `http://${probeHost}:${port}`;
  let httpReady = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    const response = await fetch(baseUrl, { signal: controller.signal });
    clearTimeout(timer);
    httpReady = response.ok;
  } catch {
    httpReady = false;
  }
  return { host: probeHost, port, inUse: true, httpReady, baseUrl };
}

/**
 * Make `port` ours for this GUI process. Only a leftover confirmed by our own
 * pid file — matching recorded process start time AND passing the node/dsh
 * image-name guard — may be stopped; any other listener (including a pid
 * file whose recorded identity cannot be confirmed, e.g. a legacy bare-pid
 * file or a recycled PID) belongs to someone else, so we hop to the next
 * free port instead of killing it.
 */
async function ensureOwnedPort(host, wantedPort, log = () => {}, deps = {}) {
  const bindable = deps.bindable || ((bindOn, port) => canBindPort(bindOn, port));
  const bindStatus = deps.bindableStatus || ((bindOn, port) => bindPortStatus(bindOn, port));
  const readPid = deps.readPidFile || readPidFile;
  const alive = deps.processAlive || processAlive;
  const startTimeOf = deps.processStartTime || processStartTime;
  const safeToKill = deps.isSafeToKill || isSafeToKill;
  const stopTree = deps.killTree || killTree;
  const clearPid = deps.clearPidFile || clearPidFile;
  const wait = deps.sleep || sleep;
  const wanted = Number(wantedPort) || 3080;
  // No listener ≠ usable: a Windows-excluded port passes the connect probe
  // but kills the harness on bind (EACCES), so confirm bindability too.
  const takeIfBindable = async () => {
    const status = deps.bindable
      ? { ok: await bindable(host, wanted), errorCode: null }
      : await bindStatus(host, wanted);
    throwBindFailure(host, wanted, status);
    if (status.ok) {
      log(`端口 ${wanted} 空闲`);
      return wanted;
    }
    const next = await findFreePort(host, wanted + 1, deps);
    log(`端口 ${wanted} 被系统保留或无权监听，改用 ${next}`);
    return next;
  };
  let probe = await probePort(host, wanted);
  if (!probe.inUse) {
    clearPid();
    return takeIfBindable();
  }

  const previous = readPid();
  const previousPid = pidFilePid(previous);
  // PIDs get reused: a bare "pid alive + named node/dsh" check can point at the
  // user's own node process. The v2 record's startTime must match what the OS
  // reports today; a legacy pid-only file is unconfirmable by definition.
  let confirmed = false;
  if (previousPid && previous && previous.startTime && alive(previousPid)) {
    const current = await startTimeOf(previousPid);
    confirmed = sameProcessStartTime(current, previous.startTime);
  }
  const killContext = pidFileShellContext(previous);
  if (previousPid && confirmed && await safeToKill(previousPid, killContext)) {
    log(`停止上次残留的 dsh（pid ${previousPid}，端口 ${previous.port || wanted}）`);
    await stopTree(previousPid, killContext);
    await wait(400);
    probe = await probePort(host, wanted);
    if (!probe.inUse) {
      clearPid();
      return takeIfBindable();
    }
  } else if (previousPid && alive(previousPid)) {
    log(`端口 ${wanted} 被占用：pid 文件指向 pid ${previousPid}，但无法确认它是上次残留的 dsh（进程启动时间不一致或文件为旧格式），改用其他端口`);
  }
  clearPid();

  const next = await findFreePort(host, wanted + 1, deps);
  log(`端口 ${wanted} 被其他程序占用，改用 ${next}`);
  return next;
}

function cancelledError(message = '启动已取消') {
  const error = new Error(message);
  error.code = 'DSH_CANCELLED';
  return error;
}

/** @param {Promise<unknown>} promise @param {AbortSignal} signal @param {() => boolean} isCurrent @param {() => Error} makeCancelled */
async function awaitWithAbort(promise, signal, isCurrent, makeCancelled) {
  if (!isCurrent() || signal.aborted) throw makeCancelled();
  /** @type {(() => void) | null} */
  let onAbort = null;
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        onAbort = () => reject(makeCancelled());
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
  if (!isCurrent()) throw makeCancelled();
}

function defaultReadPin() {
  const roots = [path.join(__dirname, '..', '..')];
  try {
    const { projectRoot } = require('./paths');
    roots.unshift(projectRoot());
  } catch {
    // electron is unavailable outside the desktop process
  }
  let lastError;
  for (const root of roots) {
    try {
      return readPin(root);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('vendor/harness-upstream.json is missing');
}

function failureRecord(phase, message, code, signal, detail = '') {
  const boundedDetail = detail ? capDiagnosticDetail(detail) : '';
  return {
    phase,
    message,
    detail: boundedDetail && boundedDetail !== message ? boundedDetail : '',
    code: code === undefined || code === null ? null : code,
    signal: signal || null,
    occurredAt: new Date().toISOString(),
  };
}

/** @param {DshManager} manager @param {Record<string, any>} options */
function resolveDshDeps(manager, options) {
  const defaults = {
    loadConfig, ensurePackagedHarness, spawnHarness, probeHarnessReady, sleep, pruneStaleCompileCaches,
    readPidFile, writePidFile, clearPidFile, killTree, processAlive, processStartTime,
    sourceHarnessStatus, resolveDshBin, resolveNpx, resolveNodeBin,
    missingDesktopForkPackages, readPin: defaultReadPin,
    resolvePnpmEntry, desktopInstallToken, taskControlToken, platformToken, mintCaptainCloudControlToken, revokeCaptainCloudControlToken,
    createDesktopHostProcess: (/** @type {any} */ opts) => new DesktopHostProcess(opts),
    isReachable: (/** @type {string} */ url, /** @type {any} */ guard) => manager.isReachable(url, guard),
    buildLaunch: manager._defaultBuildLaunch,
    ensureGhosttyAssetsInHarness: (/** @type {string} */ root) => require('../shared/ghostty-assets').ensureGhosttyAssetsInHarness(root),
  };
  /** @type {Record<string, any>} */
  const resolved = {};
  for (const [key, fallback] of Object.entries(defaults)) resolved[key] = options[key] || fallback;
  return resolved;
}

class DshManager extends EventEmitter {
  /**
   * @param {Record<string, any>} [options] 窄依赖注入；不传任何选项时全部使用生产默认实现。
   */
  constructor(options = {}) {
    super();
    /** @type {any} */ this.child = null; /** @type {any} */ this._transport = null; this.state = 'idle'; this.logs = []; this.startLogIndex = null;
    this.error = ''; this.failure = null; this.baseUrl = ''; this.sessionCookie = '';
    this.webReady = false; this.attached = false; this.host = '127.0.0.1'; this.port = 3080;
    this.generation = 0; this.inFlight = null; this._stopPromise = null; this._shellPids = new Map();
    this._compileCachePruned = false; this._pendingCompileCache = null;
    /** @type {null | (() => string)} */ this.placementHandshake = null;
    this._ensureMagpieRuntime = options.ensureMagpieRuntime;
    this._defaultBuildLaunch = (/** @type {any} */ config) => this.buildLaunch(config);
    this._deps = resolveDshDeps(this, options);
  }

  snapshot() {
    return {
      state: this.state,
      error: this.error,
      baseUrl: this.baseUrl,
      attached: this.attached,
      logs: this.logs.slice(-80),
      failure: this.failure,
    };
  }

  setState(state, extra = {}) {
    this.state = state;
    if (extra.error !== undefined) this.error = extra.error;
    if (extra.baseUrl !== undefined) this.baseUrl = extra.baseUrl;
    if (extra.attached !== undefined) this.attached = extra.attached;
    if (extra.failure !== undefined) this.failure = extra.failure;
    this.emit('state', this.snapshot());
  }

  log(line, source = 'app') {
    const text = String(line).replace(/\s+$/, '');
    if (!text) return;
    const entry = `[${source}] ${text}`;
    this.logs.push(entry);
    if (this.logs.length > LOG_LIMIT) {
      const removed = this.logs.length - LOG_LIMIT;
      this.logs.splice(0, removed);
      if (this.startLogIndex !== null) this.startLogIndex = Math.max(0, this.startLogIndex - removed);
    }
    this.emit('log', entry);
  }

  beginStartLog() {
    this.startLogIndex = this.logs.length;
  }

  currentStartLogs() {
    return this.startLogIndex === null ? [] : this.logs.slice(this.startLogIndex);
  }

  async isReachable(baseUrl, guard) {
    const probed = await this._deps.probeHarnessReady(baseUrl, { fetchImpl: fetch, timeoutMs: 1500 });
    if (typeof guard === 'function' && guard() !== true) return false;
    if (probed.cookie) this.sessionCookie = probed.cookie;
    return probed.ok;
  }

  buildLaunch(config) {
    const host = config.host || '127.0.0.1';
    const port = Number(config.port) || 3080;
    const workspace = config.workspace;
    const source = this._deps.sourceHarnessStatus();
    const skipUserPlugins = config.skipUserPlugins === true;
    const patchFiles = Array.isArray(config.patchFiles) ? config.patchFiles.filter((/** @type {unknown} */ p) => typeof p === 'string' && p) : [];
    const args = ['web'];
    if (skipUserPlugins) args.push('--skip-user-plugins');
    for (const patchFile of patchFiles) args.push('--patch', patchFile);
    // Electron owns the page in BrowserView. Official dsh web opens the OS
    // browser unless this invocation opts out.
    args.push('--host', host, '--port', String(port), '--no-open');

    if (source.present) {
      if (!source.installed || !source.built) {
        throw new Error(
          `内置源码未构建，请运行 npm run setup:harness。`,
        );
      }
      if (typeof source.root !== 'string' || !source.root) {
        throw new Error('终端组件不完整（缺少根目录），请运行 npm run setup:harness。');
      }
      const ghostty = this._deps.ensureGhosttyAssetsInHarness(source.root);
      if (!ghostty || ghostty.ok !== true) {
        const detail = ghostty && ghostty.detail ? String(ghostty.detail) : '资源检查未返回成功结果';
        throw new Error(`终端组件不完整（${detail}），请运行 npm run setup:harness。`);
      }
      const missingForks = this._deps.missingDesktopForkPackages(source.root);
      if (missingForks.length > 0) {
        this.log(`缺少桌面组件包：${missingForks.join(', ')}`, 'error');
        throw Object.assign(new Error('Wisle 缺少必要组件，请重装当前版本（源码模式运行 npm run setup:harness）。'), { detail: missingForks.join(', ') });
      }
      return {
        mode: 'desktop-host',
        command: process.execPath,
        args,
        nodeBin: process.execPath,
        harnessRoot: source.root,
        kind: 'source',
        host,
        port,
        workspace,
        skipUserPlugins,
        patchFiles,
      };
    }

    const nodeBin = this._deps.resolveNodeBin(config);
    const npxBin = this._deps.resolveNpx(nodeBin);

    const dshBin = this._deps.resolveDshBin(config);
    if (dshBin) {
      return {
        command: dshBin,
        args,
        nodeBin,
        kind: 'dsh',
        host,
        port,
        workspace,
      };
    }

    if (!npxBin) {
      throw new Error('未找到 Node.js 或 npx，请安装 Node.js 24.22.3+ 并加入 PATH。');
    }

    const pin = this._deps.readPin();
    const npm = pin && pin.npm;
    if (isUnpublishedHarnessNpm(npm)) {
      throw new Error(
        `npm 尚未发布 @deepseek-ai/dsh@${npm}，请运行 npm run setup:harness 使用本地源码。`,
      );
    }
    return {
      command: npxBin,
      args: ['--yes', `@deepseek-ai/dsh@${npm}`, ...args],
      nodeBin,
      kind: 'npx',
      host,
      port,
      workspace,
    };
  }

  spawnEnv(config, nodeBin) {
    const baseEnv = getCachedLoginShellEnvironment();
    const extras = [];
    if (baseEnv.APPDATA) extras.push(path.join(baseEnv.APPDATA, 'npm'));
    if (nodeBin) extras.push(path.dirname(nodeBin));
    let root = null;
    try { root = harnessRoot(); extras.push(path.join(root, 'node_modules', '.bin')); } catch { /* app not ready */ }
    let cacheOpts = {};
    try {
      const { app } = require('electron');
      if (typeof app?.getPath === 'function') cacheOpts = { userDataDir: app.getPath('userData'), appVersion: app.getVersion?.() };
    } catch { /* electron unavailable */ }
    const env = childSpawnEnv(config, { extras, baseEnv, ...cacheOpts });
    this._pendingCompileCache = resolveCompileCacheConfig({ baseEnv, dshHome: env.DSH_HOME, ...cacheOpts });
    env.npm_config_yes = 'true';
    if (root) env.DSH_HARNESS_ROOT = root;
    Object.assign(env, desktopInstallEnv());
    // Default rows precede user patches so plugin management can configure and disable them.
    delete env.DSHD_PROFILE_DEFAULT_PATCH;
    // A base-layer row keeps its settings writable beneath profile and home overrides.
    env.DSHD_DEEPSEEK_TOOLS_ENABLED = '1';
    if (config.defaultPatchFile) env.DSHD_PROFILE_DEFAULT_PATCH = config.defaultPatchFile;
    // Carrier declaration for Office rows in any profile layer that reads it;
    // the desktop overlay already carries absolute paths, so a missing
    // payload simply leaves this unset.
    Object.assign(env, officeRuntimeEnv());
    env.DSHD_WHALE_UI_ENABLED = '1';
    env.DSHD_WHALE_UI_HOST = require('./whale-ui-host').whaleUiHostFile();
    env.DSHD_PARENT_PID = String(process.pid);
    delete env.DSHD_SCHEDULE_ENABLED;
    if (config.scheduleEnabled !== false && !(config.disabledPlugins || []).includes('@deepseek-ai/dsh-schedule')) env.DSHD_SCHEDULE_ENABLED = '1';
    return env;
  }

  /**
   * 单飞入口：已有 in-flight start 时直接复用；ready 且子进程存活时直接返回。
   */
  async start(options = {}) {
    if (this.inFlight) {
      return this.inFlight;
    }
    if (this.state === 'ready' && this.child && this.child.exitCode === null) {
      return this.baseUrl;
    }
    const run = this._start(options);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    }
  }

  /** @param {() => boolean} isCurrent */
  async _cleanupLeftoverTransport(isCurrent) {
    const leftover = this._transport;
    if (leftover) {
      this.log(`清理残留 ${leftover.label} 进程（pid ${leftover.pid ?? 'unknown'}）`);
      await leftover.stop(false).catch(() => { /* best-effort leftover cleanup */ });
      if (this._transport === leftover) this._transport = null;
      if (this.child === leftover.child) this.child = null;
      this._clearPidFile();
      if (!isCurrent()) throw cancelledError();
      return;
    }
    if (this.child) {
      const leftoverChild = this.child;
      this.log(`清理残留 dsh 进程（pid ${leftoverChild.pid}）`);
      await this._stopOwnedProcess(leftoverChild.pid, { directChild: true });
      if (this.child === leftoverChild) this.child = null;
      this._clearPidFile();
      await this._sleep(300);
      if (!isCurrent()) throw cancelledError();
    }
  }

  /** @param {any} launch */
  _logLaunchMode(launch) {
    if (launch.mode === 'desktop-host') this.log(`从官方 Host 启动 ${launch.harnessRoot || launch.args[0]}`);
    else if (launch.kind === 'dsh') this.log(`启动 ${launch.command}`);
    else this.log('通过 npx 启动 @deepseek-ai/dsh（首次会下载运行时）');
  }

  async _start(options = {}) {
    const gen = ++this.generation;
    const isCurrent = () => gen === this.generation;
    if (this._stopPromise) {
      // 与 stop 重叠：等 stop 收尾后再启动，避免互相踩踏
      await this._stopPromise;
      if (!isCurrent()) throw cancelledError();
    }
    if (this.state !== 'starting') this.beginStartLog();
    await this._cleanupLeftoverTransport(isCurrent);

    const config = options.configSnapshot || this._loadConfig();
    if (!config.workspace || !fs.existsSync(config.workspace)) {
      throw new Error(`工作区不存在：${config.workspace || '(空)'}。请重新选择工作区。`);
    }
    const loginEnv = awaitLoginShellEnvironment();
    const prepOverlays = this._prepareStartRuntime(isCurrent).then((harnessRoot) => prepareStartPluginOverlays(options, { harnessRoot, isCurrent, cancelledError, log: (l, s) => this.log(l, s) }));
    [options] = await Promise.all([prepOverlays, loginEnv]);
    if (!isCurrent()) throw cancelledError();

    const launchPrepStart = Date.now();
    const port = Number(options.port) || Number(config.port) || 3080;
    const launch = await this._buildLaunchAsync({ ...config, ...options, port });
    await yieldIfSlow(launchPrepStart);
    if (!isCurrent()) throw cancelledError();

    const expectedUrl = `http://${connectHost(launch.host)}:${launch.port}`;
    this.host = launch.host; this.port = launch.port; this.error = '';
    this.attached = false; this.webReady = false; this.sessionCookie = '';
    this.setState('starting', { baseUrl: expectedUrl, attached: false, failure: null });
    this.log(`工作区 ${config.workspace}`);
    this.log(`启动本机服务 ${expectedUrl}`);
    this._logLaunchMode(launch);

    return this._startTransport({ gen, isCurrent, config, options, launch, expectedUrl });
  }

  _prepareStartEnv(/** @type {any} */ config, /** @type {any} */ options, /** @type {any} */ launch) {
    const env = this.spawnEnv({ ...config, defaultPatchFile: options.defaultPatchFile }, launch.nodeBin);
    require('./model-relay/harness').attachRelayCredential(env);
    this.log(`子进程 DSH_HOME ${env.DSH_HOME}`);
    return env;
  }

  _trackSpawnedPid(/** @type {any} */ spawned, /** @type {number} */ port, /** @type {boolean} */ isShell, /** @type {() => boolean} */ isCurrent) {
    /** @type {any} */ let pidRecordError = null;
    const promise = spawned?.pid
      ? Promise.resolve().then(() => this._processStartTime(spawned.pid)).then((startTime) => {
        if (isCurrent() && this.child === spawned) this._writePidFile(spawned.pid, port, startTime, isShell);
      }).catch((/** @type {any} */ error) => { pidRecordError = error; })
      : Promise.resolve();
    return { promise, getError: () => pidRecordError };
  }

  /** @param {number} gen @param {any} transport @param {{ code?: number | null, signal?: string | null, message?: string, output?: string }} info */
  _onTransportExit(gen, transport, info) {
    if (gen !== this.generation || this._transport !== transport) return;
    this._transport = null;
    if (this.child === transport.child) this.child = null;
    this._clearPidFile();
    this._revokeCaptainControlToken();
    this.sessionCookie = '';
    if (this.state === 'stopping' || this.state === 'idle' || (this.state === 'error' && this.failure)) return;
    const technical = info.message || `${transport.label} 进程结束（code ${info.code ?? 'null'}, signal ${info.signal || 'none'}）`;
    const rawMessage = info.message || `${transport.label} 服务已退出，请重试。`;
    const message = summarizeErrorText(rawMessage, { fallback: `${transport.label} 服务已退出，请重试。` });
    const detail = [technical !== message ? technical : '', typeof info.output === 'string' ? info.output.trim() : ''].filter(Boolean).join('\n');
    this.error = message;
    for (const line of String(detail || message).split(/\r?\n/)) { if (line) this.log(line, 'error'); }
    this.setState('error', { error: message, failure: failureRecord('runtime', message, info.code ?? null, info.signal ?? null, detail) });
  }

  /** @param {any} error @param {() => boolean} isCurrent @param {any} transport @param {any} spawnedChild */
  async _handleTransportStartError(error, isCurrent, transport, spawnedChild) {
    if (!isCurrent()) {
      await transport?.stop(false).catch(() => { /* cleanup after cancelled start */ });
      if (this._transport === transport) this._transport = null;
      if (this.child === spawnedChild) this.child = null;
      this._clearPidFile();
      this._revokeCaptainControlToken();
      throw error && error.code === 'DSH_CANCELLED' ? error : cancelledError();
    }
    if (!this.failure) {
      const message = formatHostFailureMessage(error);
      const detail = formatHostFailureDetail(error);
      this.error = message;
      for (const line of String(detail || message).split(/\r?\n/)) { if (line) this.log(line, 'error'); }
      const { code, signal } = extractTransportExitStatus(error);
      this.setState('error', { error: message, failure: failureRecord('startup', message, code, signal, detail) });
    }
    await transport?.stop(false).catch(() => { /* cleanup after startup abort */ });
    if (this._transport === transport) this._transport = null;
    if (this.child === spawnedChild) this.child = null;
    this._clearPidFile();
    this._revokeCaptainControlToken();
    throw error;
  }

  /** @param {{ gen: number, isCurrent: () => boolean, config: any, options: any, launch: any, expectedUrl: string }} ctx */
  async _startTransport({ gen, isCurrent, config, options, launch, expectedUrl }) {
    const env = this._prepareStartEnv(config, options, launch);
    if (!isCurrent()) throw cancelledError();
    /** @type {any} */ let transport = null;
    /** @type {any} */ let spawnedChild = null;
    const safeRoot = () => { try { return harnessRoot(); } catch { return ''; } };
    try {
      transport = createHostTransport({
        launch,
        config,
        options,
        env,
        expectedUrl,
        harnessRootFallback: launch.harnessRoot || safeRoot(),
        pnpmEntry: this._deps.resolvePnpmEntry(),
        internalSecrets: {
          DSH_DESKTOP_INSTALL_TOKEN: this._deps.desktopInstallToken(),
          DSHD_TASK_CONTROL_TOKEN: this._deps.taskControlToken(),
          DSHD_PLATFORM_TOKEN: this._deps.platformToken(),
          DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: this._rotateCaptainControlToken(),
          ...(launch.mode === 'desktop-host' && this.placementHandshake
            ? { DSH_CLOUD_PLACEMENT_HANDSHAKE: this.placementHandshake() } : {}),
        },
        createDesktopHostProcess: this._deps.createDesktopHostProcess,
        isCurrent,
        cancelledError,
        spawnHarness: (cmd, args, opts) => this._spawnHarness(cmd, args, opts),
        isReachable: (url, guard) => this._isReachable(url, guard),
        sleep: (ms) => this._sleep(ms),
        stopOwnedProcess: (pid, ctxOverride) => this._stopOwnedProcess(pid, ctxOverride),
        isSafeToKill,
        shellPids: this._shellPids,
        onWebReady: (url) => {
          if (gen === this.generation && this._transport === transport) {
            this.baseUrl = url;
            this.webReady = true;
          }
        },
      });
      transport.onLog((line) => this.log(line, 'dsh'));
      transport.onExit((/** @type {any} */ info) => this._onTransportExit(gen, transport, info));
      this._transport = transport;

      const startPromise = transport.start();
      spawnedChild = transport.child || null;
      this.child = spawnedChild;
      const pidTracker = this._trackSpawnedPid(
        spawnedChild,
        launch.port,
        transport.isShell,
        () => !transport.ended && isCurrent(),
      );
      const ready = await startPromise;
      await pidTracker.promise;
      if (pidTracker.getError()) throw pidTracker.getError();
      if (!isCurrent()) throw cancelledError();
      if (ready.authenticationCookie) this.sessionCookie = ready.authenticationCookie;
      this.webReady = true;
      this.setState('ready', { baseUrl: ready.baseUrl, attached: false, failure: null });
      this._pruneStaleCompileCacheOnce();
      this.log(`Web UI 就绪 ${ready.baseUrl}`);
      return ready.baseUrl;
    } catch (error) {
      return this._handleTransportStartError(error, isCurrent, transport, spawnedChild);
    }
  }

  async stop() {
    // Every stop request also cancels a start queued behind an earlier stop.
    this.generation += 1;
    this.preparationAbort?.abort();
    this.inFlight = null;
    if (this._stopPromise) {
      return this._stopPromise;
    }
    const run = this._doStop();
    this._stopPromise = run;
    try {
      await run;
    } finally {
      if (this._stopPromise === run) {
        this._stopPromise = null;
      }
    }
  }

  async _resolvePidFileTarget() {
    const entry = this._readPidFile();
    const pid = pidFilePid(entry);
    if (!pid) return null;
    if (entry?.startTime && processAlive(pid) && sameProcessStartTime(await this._processStartTime(pid), entry.startTime)) return { pid, context: pidFileShellContext(entry) };
    if (processAlive(pid)) this.log(`跳过停止残留 pid ${pid}：进程启动时间无法确认一致`);
    return null;
  }
  /** @param {() => boolean} isCurrent */
  async _prepareStartRuntime(isCurrent) {
    const magpieReady = (async () => {
      try { await (this._ensureMagpieRuntime || ensureMagpieRuntime)(); }
      catch (error) { if (isCurrent()) this.log(`Magpie 不可用：${error.message}`, 'app'); }
    })();
    if (!isCurrent()) throw cancelledError();
    const preparationAbort = new AbortController();
    this.preparationAbort = preparationAbort;
    try {
      const root = await this._ensurePackagedHarness((/** @type {string} */ line) => { if (isCurrent()) this.log(line); }, { signal: preparationAbort.signal });
      await awaitWithAbort(magpieReady, preparationAbort.signal, isCurrent, cancelledError);
      return root;
    } catch (error) {
      if (!isCurrent() || error?.code === 'DSH_CANCELLED') throw isCurrent() ? error : cancelledError();
      this.log(`准备运行时失败：${error.message}`, 'error');
      throw new Error('无法准备运行环境，请重试。', { cause: error });
    } finally {
      if (this.preparationAbort === preparationAbort) this.preparationAbort = null;
    }
  }

  async _doStop() {
    this.attached = false;
    this.sessionCookie = '';
    const transport = this._transport;
    const child = this.child;
    const targetPid = transport?.pid ?? child?.pid ?? null;
    try {
      if (transport) {
        this.setState('stopping', { error: '' });
        this.log(`停止 ${transport.label}（pid ${transport.pid ?? 'unknown'}）`);
        await transport.stop(false);
        if (this._transport === transport) this._transport = null;
      } else {
        const target = await this._resolvePidFileTarget();
        if (target) {
          this.setState('stopping', { error: '' });
          this.log(`停止 dsh（pid ${target.pid}）`);
          await this._stopOwnedProcess(target.pid, target.context);
        }
      }
    } catch (error) {
      const message = formatHostFailureMessage(error);
      const detail = formatHostFailureDetail(error);
      for (const line of String(detail || message).split(/\r?\n/)) { if (line) this.log(line, 'error'); }
      const fallbackPid = targetPid ?? pidFilePid(this._readPidFile());
      if (fallbackPid && !this._processAlive(fallbackPid)) return this._finishIdleStop(child);
      this.setState('error', { error: message, failure: failureRecord('stop', message, null, null, detail) });
      throw error;
    }
    this._finishIdleStop(child);
  }

  _finishIdleStop(/** @type {any} */ child) {
    this._transport = null;
    if (this.child === child) this.child = null;
    this._clearPidFile();
    this._revokeCaptainControlToken();
    this.baseUrl = '';
    this.webReady = false;
    this.sessionCookie = '';
    if (this.state !== 'idle') this.setState('idle', { error: '', failure: null });
  }
  _revokeCaptainControlToken() { this._deps.revokeCaptainCloudControlToken?.(CAPTAIN_HOST_CALLER_ID); }
  _rotateCaptainControlToken() {
    this._revokeCaptainControlToken();
    return this._deps.mintCaptainCloudControlToken?.(CAPTAIN_HOST_CALLER_ID) || '';
  }
  async restart() { await this.stop(); await this._sleep(50); return this.start(); }

  _pruneStaleCompileCacheOnce() {
    if (this._compileCachePruned || !this._pendingCompileCache?.managedRoot) return;
    this._compileCachePruned = true;
    Promise.resolve(this._deps.pruneStaleCompileCaches(this._pendingCompileCache.managedRoot, this._pendingCompileCache.version))
      .catch((error) => { this.log(`清理旧编译缓存失败：${error?.message || error}`, 'app'); });
  }
  _loadConfig() { return this._deps.loadConfig(); }
  _ensurePackagedHarness(log, options) { return this._deps.ensurePackagedHarness(log, options); }
  _spawnHarness(command, args, options) { return this._deps.spawnHarness(command, args, options); }
  _isReachable(url, guard) { return this._deps.isReachable(url, guard); }
  _sleep(ms) { return this._deps.sleep(ms); }
  _readPidFile() { return this._deps.readPidFile(); }
  _writePidFile(pid, port, startTime, shell) { return this._deps.writePidFile(pid, port, startTime, shell); }
  /** @param {number} pid */
  _processAlive(pid) { return this._deps.processAlive(pid); }
  _processStartTime(pid) { return this._deps.processStartTime(pid); }
  _clearPidFile() { return this._deps.clearPidFile(); }
  _killTree(pid, context) { return this._deps.killTree(pid, context); }
  async _stopOwnedProcess(pid, contextOverride) {
    const baseContext = managedShellStopContext(this._shellPids, pid);
    const context = contextOverride ? { ...(baseContext || {}), ...contextOverride } : baseContext;
    const stopped = await this._killTree(pid, context);
    if (stopped === false && this._processAlive(pid)) {
      const error = new Error('无法安全停止 Wisle 服务，请手动结束或重启电脑。');
      error.code = 'DSH_STOP_FAILED';
      /** @type {any} */ (error).detail = `refused to stop dsh process (pid ${pid}): identity check failed`;
      throw error;
    }
  }
  _buildLaunch(config) { return this._deps.buildLaunch(config); }
  async _buildLaunchAsync(config) {
    if (this._deps.buildLaunch !== this._defaultBuildLaunch) return this._deps.buildLaunch(config);
    const source = this._deps.sourceHarnessStatus();
    if (!source.present) {
      if (this._deps.resolveDshBin === resolveDshBin) await whichAllAsync(process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
      return this.buildLaunch(config);
    }
    if (this._deps.missingDesktopForkPackages !== missingDesktopForkPackages) return this.buildLaunch(config);
    const prechecked = await missingDesktopForkPackagesAsync(source.root);
    const originalForks = this._deps.missingDesktopForkPackages;
    this._deps.missingDesktopForkPackages = () => prechecked;
    try { return this.buildLaunch(config); } finally { this._deps.missingDesktopForkPackages = originalForks; }
  }
}

module.exports = {
  isSafeToKill,
  processImageName,
  killTree,
  DshManager,
  parsePidFile,
  processStartTime,
  resolveNodeBin,
  resolveDshBin,
  whichCandidates,
  sourceHarnessStatus,
  missingDesktopForkPackages,
  probePort,
  findFreePort,
  ensureOwnedPort,
  canBindPort,
  connectHost,
  readyUrlPattern,
  harnessSpawnPlan,
};
