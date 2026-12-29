'use strict';

/**
 * Parent controller for the Wisle thin-wrapper Host process using the official
 * @deepseek-ai/dsh-desktop-host IPC handshake and lifecycle protocol.
 */

const { randomBytes } = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { killProcessTree: defaultKillProcessTree, spawnTreeOptions } = require('../shared/process-tree');
const { INTERNAL_SECRET_KEYS, stripSensitiveEnvKeys, sanitizeInternalSecrets } = require('../shared/secret');
const { parseOwnedHostUrl } = require('../shared/host-url');
const {
  resolveDshInstallAnchor,
  resolveDshCliEntry,
  resolveDshWebDistIndex,
} = require('../shared/dsh-install-anchor');
const { resolveDesktopNodeBinDir } = require('./pnpm-runtime');
const { attachLineStream } = require('./dsh-output-buffer');
const { MAX_SUMMARY_CHARS, hasStackOrDiagnosticDump, summarizeErrorText } = require('../shared/error-format');

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const POST_SHUTDOWN_EXIT_GRACE_MS = 2_000;
const MAX_OUTPUT_LINES = 80;
const BASE64URL_SECRET_RE = /^[A-Za-z0-9_-]{43}$/u;
const DESKTOP_HOST_INTERNAL_SECRET_KEYS = Object.freeze([
  ...INTERNAL_SECRET_KEYS,
  'DSH_CAPTAIN_CLOUD_CONTROL_TOKEN',
]);

/** Error raised when the Host child reports a structured fatal startup failure over IPC. */
class DesktopHostFatalError extends Error {
  /**
   * @param {string} hostMessage
   * @param {string} [diagnostic]
   */
  constructor(hostMessage, diagnostic = '') {
    const rawMessage = String(hostMessage || '');
    const rawDiagnostic = String(diagnostic || '');
    const summary = summarizeErrorText(rawMessage, {
      diagnostic: rawDiagnostic,
      maxChars: MAX_SUMMARY_CHARS,
      fallback: 'Desktop host fatal error',
    });
    super(summary);
    this.name = 'DesktopHostFatalError';
    this.hostMessage = rawMessage;
    this.diagnostic = rawDiagnostic;
    this.summary = summary;
  }
}

/** Error raised when the Host child exits before reaching ready or graceful stop. */
class DesktopHostUncleanExitError extends Error {
  /**
   * @param {number | null} code
   * @param {string | null} signal
   * @param {string} [output]
   */
  constructor(code, signal, output = '') {
    const rawOutput = String(output || '');
    const status = signal ? `signal ${signal}` : `code ${code === null ? 'null' : code}`;
    const prefix = `Desktop host exited unexpectedly (${status})`;
    const excerpt = rawOutput
      ? summarizeErrorText(rawOutput, { maxChars: Math.max(80, MAX_SUMMARY_CHARS - prefix.length - 2), fallback: '' })
      : '';
    const summary = excerpt ? `${prefix}: ${excerpt}` : prefix;
    super(summary);
    this.name = 'DesktopHostUncleanExitError';
    this.code = code;
    this.signal = signal;
    this.output = rawOutput;
    this.summary = summary;
  }
}

/**
 * Resolve the ESM Host entry path, rewriting `app.asar` to `app.asar.unpacked` for packaged runs.
 * @param {string} [baseDir]
 * @returns {string}
 */
function resolveWisleDesktopHostEntry(baseDir = __dirname) {
  const raw = path.join(baseDir, 'wisle-desktop-host.mjs');
  if (/(^|[\\/])app\.asar\.unpacked(?=[\\/]|$)/i.test(raw)) return raw;
  return raw.replace(/(^|[\\/])app\.asar(?=[\\/]|$)/i, '$1app.asar.unpacked');
}

/**
 * Probe both packaged `node_modules/@deepseek-ai/*` and source `apps/*` anchors under a harness root.
 * @param {string | null | undefined} harnessRoot
 */
function resolveDshAnchors(harnessRoot) {
  if (!harnessRoot || typeof harnessRoot !== 'string') {
    return {
      harnessRoot: '',
      dshAnchor: null,
      desktopHostAnchor: null,
      cliBin: null,
      webDist: null,
      present: false,
      installed: false,
      built: false,
    };
  }
  const firstFile = (/** @type {string[]} */ items) => items.find((item) => fs.existsSync(item)) || null;
  const dshAnchor = resolveDshInstallAnchor(harnessRoot);
  const desktopHostAnchor = firstFile([
    path.join(harnessRoot, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'package.json'),
    path.join(harnessRoot, 'apps', 'desktop-host', 'package.json'),
  ]);
  const cliBin = firstFile([
    path.join(harnessRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    path.join(harnessRoot, 'apps', 'cli', 'lib', 'bin.js'),
    path.join(harnessRoot, 'apps', 'cli', 'src', 'bin.ts'),
  ]) || resolveDshCliEntry(harnessRoot);
  const webDist = resolveDshWebDistIndex(harnessRoot) || firstFile([
    path.join(harnessRoot, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'dist', 'index.html'),
    path.join(harnessRoot, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-web-app', 'dist', 'index.html'),
  ]);
  const hasDshModule = fs.existsSync(path.join(harnessRoot, 'node_modules', '@deepseek-ai', 'dsh'));
  const hasRootModules = fs.existsSync(path.join(harnessRoot, 'node_modules'));
  return {
    harnessRoot,
    dshAnchor,
    desktopHostAnchor,
    cliBin,
    webDist,
    present: Boolean(cliBin),
    installed: Boolean(hasDshModule || hasRootModules),
    built: Boolean(cliBin && cliBin.endsWith('.js') && webDist),
  };
}

/**
 * Extract non-empty trimmed `diagnostic` or `detail` string from an object/error.
 * @param {unknown} value
 * @returns {string}
 */
function extractAttachedDetail(value) {
  if (!value || typeof value !== 'object') return '';
  const rec = /** @type {{ diagnostic?: unknown, detail?: unknown }} */ (value);
  if (typeof rec.diagnostic === 'string' && rec.diagnostic.trim()) return rec.diagnostic.trim();
  if (typeof rec.detail === 'string' && rec.detail.trim()) return rec.detail.trim();
  return '';
}

/**
 * Format a concise user-facing failure summary (without multi-KB diagnostic blobs or stack traces).
 * @param {unknown} error
 * @param {string} [fallback]
 * @returns {string}
 */
function formatHostFailureMessage(error, fallback = 'Unknown error') {
  if (error instanceof DesktopHostFatalError || error instanceof DesktopHostUncleanExitError) {
    return error.summary || error.message;
  }
  if (error instanceof Error) {
    return summarizeErrorText(error.message || error.name, {
      diagnostic: extractAttachedDetail(error),
      maxChars: MAX_SUMMARY_CHARS,
      fallback,
    });
  }
  if (error && typeof error === 'object' && typeof /** @type {{ message?: unknown }} */ (error).message === 'string') {
    return summarizeErrorText(/** @type {{ message: string }} */ (error).message, {
      diagnostic: extractAttachedDetail(error),
      maxChars: MAX_SUMMARY_CHARS,
      fallback,
    });
  }
  if (!error) return fallback;
  return summarizeErrorText(error, { maxChars: MAX_SUMMARY_CHARS, fallback });
}

/**
 * Format the full verbose diagnostic detail for logs, forensics, and collapsible UI drawers.
 * Returns an empty string when the error has no extra detail beyond its concise summary.
 * @param {unknown} error
 * @returns {string}
 */
function formatHostFailureDetail(error) {
  if (!error) return '';
  if (error instanceof DesktopHostFatalError) {
    const full = [error.hostMessage, error.diagnostic].filter(Boolean).join('\n').trim();
    return full && full !== (error.summary || error.message) ? full : '';
  }
  if (error instanceof DesktopHostUncleanExitError) {
    const output = error.output.trim();
    return output ? `${error.summary || error.message}\n${output}` : '';
  }
  const extraText = extractAttachedDetail(error);
  const rawMsg = error instanceof Error
    ? String(error.message || '').trim()
    : (typeof error === 'object' && typeof /** @type {{ message?: unknown }} */ (error).message === 'string'
      ? /** @type {{ message: string }} */ (error).message.trim()
      : String(error).trim());
  if (extraText) {
    return rawMsg && !extraText.includes(rawMsg) ? `${rawMsg}\n${extraText}` : extraText;
  }
  const summary = formatHostFailureMessage(error);
  return rawMsg && rawMsg !== summary ? rawMsg : '';
}

/**
 * Format a compact recovery reason preserving short non-stack multi-line reports (e.g. web boot audits).
 * @param {unknown} error
 * @param {string} [fallback]
 * @returns {string}
 */
function formatPluginSkipReason(error, fallback = 'Wisle 服务启动失败') {
  if (error instanceof Error
    && !(error instanceof DesktopHostFatalError)
    && !(error instanceof DesktopHostUncleanExitError)
    && typeof error.message === 'string'
    && error.message.length > 0
    && error.message.length <= MAX_SUMMARY_CHARS
    && !hasStackOrDiagnosticDump(error.message)) {
    return error.message;
  }
  return formatHostFailureMessage(error, fallback);
}

/** @returns {string} */
function generateHostSecret() {
  return randomBytes(32).toString('base64url');
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {Record<string, string | undefined> | undefined} sourceEnv */
function sanitizeChildEnv(sourceEnv) {
  const env = stripSensitiveEnvKeys(sourceEnv);
  env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

/**
 * Attach UTF-8 line-buffered stream forwarding and capture bounded output lines.
 * @param {import('node:stream').Readable | null} stream
 * @param {'info' | 'error'} level
 * @param {string[]} lines
 * @param {(line: string, level: 'info' | 'error') => void} [onLog]
 */
function captureLines(stream, level, lines, onLog) {
  attachLineStream(stream, (line) => {
    if (!line) return;
    lines.push(line);
    if (lines.length > MAX_OUTPUT_LINES) lines.shift();
    if (onLog) onLog(line, level);
  });
}

/**
 * Manages the lifecycle and IPC handshake of a spawned Wisle thin-wrapper Host process.
 */
class DesktopHostProcess {
  /**
   * @param {{
   *   harnessRoot: string,
   *   workspace: string,
   *   profile?: string,
   *   patchFiles?: string[],
   *   skipUserPlugins?: boolean,
   *   host?: string,
   *   port?: number,
   *   primaryRuntime?: string,
   *   dshHome?: string,
   *   pnpmEntry?: string | null,
   *   nodeBinDir?: string,
   *   internalSecrets?: Record<string, string>,
   *   env?: Record<string, string | undefined>,
   *   entryPath?: string,
   *   nodeExecutable?: string,
   *   extraArgs?: string[],
   *   shutdownTimeoutMs?: number,
   *   spawn?: Function,
   *   killProcessTree?: Function,
   *   onLog?: (line: string, level: 'info' | 'error') => void,
   *   onExit?: (info: { code: number | null, signal: string | null, output: string }) => void,
   * }} options
   */
  constructor(options) {
    this.options = options;
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null;
    this._started = false;
    this._ready = false;
    this._stopping = false;
    this._gracefulExit = false;
    this._handshakeSent = false;
    /** @type {string[]} */
    this._outputLines = [];
    /** @type {Promise<void> | null} */
    this._stopPromise = null;
    /** @type {Promise<{ code: number | null, signal: string | null }>} */
    this._exitPromise = Promise.resolve({ code: null, signal: null });
    /** @type {() => void} */
    let resolveShutdown = () => {};
    /** @type {Promise<void>} */
    this._shutdownCompletePromise = new Promise((resolve) => {
      resolveShutdown = () => resolve(undefined);
    });
    this._resolveShutdownComplete = resolveShutdown;
    this._spawn = options.spawn || defaultSpawn;
    this._killProcessTree = options.killProcessTree || defaultKillProcessTree;
    this._shutdownTimeoutMs = Number(options.shutdownTimeoutMs) > 0
      ? Number(options.shutdownTimeoutMs)
      : DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this._credential = '';
    this._startReject = null;
    this._startResolve = null;
  }

  /** @returns {number | null} */
  get pid() {
    return this.child && typeof this.child.pid === 'number' ? this.child.pid : null;
  }

  /**
   * Spawn the thin-wrapper Host process, drive IPC authentication + boot config, and await ready.
   * @returns {Promise<{ url: string, baseUrl: string, injections: unknown[], authenticationCookie: string }>}
   */
  start() {
    if (this._started) {
      return Promise.reject(new Error('DesktopHostProcess.start() may only be called once'));
    }
    this._started = true;
    const token = generateHostSecret();
    if (!BASE64URL_SECRET_RE.test(token)) {
      return Promise.reject(new Error('Generated desktop host credential has invalid length'));
    }
    this._credential = token;

    const entryPath = this.options.entryPath || resolveWisleDesktopHostEntry();
    const nodeExecutable = this.options.nodeExecutable || process.execPath;
    const extraArgs = Array.isArray(this.options.extraArgs) ? this.options.extraArgs : [];
    const args = ['--expose-internals', ...extraArgs, entryPath];
    const env = sanitizeChildEnv(this.options.env);
    const spawnOpts = {
      cwd: this.options.workspace || undefined,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
      ...spawnTreeOptions(),
    };

    const readiness = new Promise((resolve, reject) => {
      this._startResolve = resolve;
      this._startReject = reject;
    });

    /** @type {(info: { code: number | null, signal: string | null }) => void} */
    let resolveExit = () => {};
    this._exitPromise = new Promise((resolve) => { resolveExit = resolve; });

    const child = this._spawn(nodeExecutable, args, spawnOpts);
    this.child = child;
    captureLines(child.stdout, 'info', this._outputLines, this.options.onLog);
    captureLines(child.stderr, 'error', this._outputLines, this.options.onLog);

    child.on('message', (/** @type {unknown} */ msg) => this._handleMessage(msg));
    child.on('error', (/** @type {Error} */ err) => this._handleChildError(err));
    child.on('exit', (/** @type {number | null} */ code, /** @type {string | null} */ signal) => {
      this._handleChildExit(code, signal, resolveExit);
    });

    return readiness;
  }

  /** @param {unknown} message */
  _handleMessage(message) {
    if (!isPlainObject(message) || typeof message.type !== 'string') {
      this._failProtocol('Received malformed IPC message from desktop host');
      return;
    }
    if (message.type === 'starting') {
      if (message.runId !== undefined && typeof message.runId !== 'string') {
        this._failProtocol('Desktop host sent invalid starting runId');
        return;
      }
      this._sendHandshake();
      return;
    }
    if (message.type === 'ready') {
      this._handleReadyMessage(message);
      return;
    }
    if (message.type === 'fatal') {
      if (typeof message.message !== 'string'
        || (message.diagnostic !== undefined && typeof message.diagnostic !== 'string')) {
        this._failProtocol('Desktop host sent malformed fatal message');
        return;
      }
      this._rejectStart(new DesktopHostFatalError(message.message, message.diagnostic || ''));
      return;
    }
    if (message.type === 'shutdown-complete') {
      this._gracefulExit = true;
      this._resolveShutdownComplete();
      return;
    }
    this._failProtocol(`Unexpected IPC message type from desktop host: ${String(message.type)}`);
  }

  _sendHandshake() {
    if (this._handshakeSent || !this.child || !this.child.connected) return;
    this._handshakeSent = true;
    this.child.send({ type: 'desktop-auth', secret: this._credential });
    const nodeBinDir = this.options.nodeBinDir !== undefined
      ? this.options.nodeBinDir
      : (resolveDesktopNodeBinDir({ harnessRoot: this.options.harnessRoot }) || undefined);
    this.child.send({
      type: 'wisle-boot-config',
      harnessRoot: this.options.harnessRoot,
      workspace: this.options.workspace,
      profile: this.options.profile || 'web',
      patchFiles: Array.isArray(this.options.patchFiles) ? this.options.patchFiles : [],
      skipUserPlugins: Boolean(this.options.skipUserPlugins),
      host: this.options.host || '127.0.0.1',
      port: Number(this.options.port) || 0,
      ...(this.options.primaryRuntime === undefined ? {} : { primaryRuntime: this.options.primaryRuntime }),
      ...(this.options.dshHome ? { dshHome: this.options.dshHome } : {}),
      ...(this.options.pnpmEntry ? { pnpmEntry: this.options.pnpmEntry } : {}),
      nodeBinDir,
      internalSecrets: sanitizeInternalSecrets(this.options.internalSecrets, DESKTOP_HOST_INTERNAL_SECRET_KEYS),
      env: sanitizeChildEnv(this.options.env),
    });
  }

  /** @param {Record<string, unknown>} message */
  _handleReadyMessage(message) {
    if (this._ready) return;
    if (typeof message.url !== 'string') {
      this._failProtocol('Desktop host ready message missing url');
      return;
    }
    if (message.injections !== undefined && !Array.isArray(message.injections)) {
      this._failProtocol('Desktop host ready message has invalid injections');
      return;
    }
    const parsed = parseOwnedHostUrl(message.url, this.options.host || '127.0.0.1');
    if (!parsed) {
      this._failProtocol(`Desktop host ready URL rejected: ${message.url}`);
      return;
    }
    this._ready = true;
    const injections = Array.isArray(message.injections) ? message.injections : [];
    const authenticationCookie = `dsh-desktop-session=${this._credential}`;
    if (this._startResolve) {
      this._startResolve({
        url: message.url,
        baseUrl: parsed.origin,
        injections,
        authenticationCookie,
      });
      this._startResolve = null;
      this._startReject = null;
    }
  }

  /** @param {string} reason */
  _failProtocol(reason) {
    const err = new Error(reason);
    if (!this._ready) {
      this._rejectStart(err);
    } else if (this.options.onLog) {
      this.options.onLog(reason, 'error');
    }
  }

  /** @param {Error} error */
  _rejectStart(error) {
    if (this._startReject) {
      const reject = this._startReject;
      this._startResolve = null;
      this._startReject = null;
      reject(error);
    }
  }

  /** @param {Error} error */
  _handleChildError(error) {
    this._rejectStart(error);
  }

  /**
   * @param {number | null} code
   * @param {string | null} signal
   * @param {(info: { code: number | null, signal: string | null }) => void} resolveExit
   */
  _handleChildExit(code, signal, resolveExit) {
    const output = this._outputLines.join('\n');
    if (!this._ready && !this._stopping) {
      this._rejectStart(new DesktopHostUncleanExitError(code, signal, output));
    } else if (!this._ready && this._stopping) {
      this._rejectStart(new Error('Desktop host stopped before ready'));
    }
    resolveExit({ code, signal });
    if (this.options.onExit && !this._stopping) {
      this.options.onExit({ code, signal, output });
    }
  }

  /**
   * Request graceful IPC shutdown, escalating to `killProcessTree` if the timeout expires.
   * @param {boolean} [requireGraceful]
   * @returns {Promise<void>}
   */
  stop(requireGraceful = false) {
    if (this._stopPromise) return this._stopPromise;
    this._stopping = true;
    this._stopPromise = (async () => {
      const child = this.child;
      if (!child || !this._exitPromise) return;
      if (child.exitCode !== null || child.signalCode !== null) {
        await this._exitPromise;
        if (requireGraceful && !this._gracefulExit) {
          throw new Error('Desktop host exited before graceful shutdown');
        }
        return;
      }
      await this._gracefulShutdownOrEscalate(child, requireGraceful);
    })();
    return this._stopPromise;
  }

  /** @param {import('node:child_process').ChildProcess} child @param {boolean} requireGraceful */
  async _gracefulShutdownOrEscalate(child, requireGraceful) {
    let sentShutdown = false;
    try {
      if (child.connected) {
        child.send({ type: 'shutdown' });
        sentShutdown = true;
      }
    } catch {
      /* channel may already be closing */
    }
    const completed = await waitWithTimeout(
      sentShutdown
        ? Promise.race([
          this._shutdownCompletePromise.then(() => waitWithTimeout(this._exitPromise, POST_SHUTDOWN_EXIT_GRACE_MS)),
          this._exitPromise.then(() => true),
        ])
        : this._exitPromise.then(() => true),
      this._shutdownTimeoutMs,
    );
    if (!completed && child.pid && child.exitCode === null && child.signalCode === null) {
      await this._killProcessTree(child.pid, { timeoutMs: 3000 });
      await waitWithTimeout(this._exitPromise, 3000);
    }
    if (requireGraceful && !this._gracefulExit) {
      throw new Error('Desktop host did not complete graceful shutdown');
    }
  }
}

/** @param {Promise<unknown>} promise @param {number} ms */
function waitWithTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, ms);
    timer.unref?.();
    promise.then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result !== false);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

/**
 * Build constructor options for {@link DesktopHostProcess} from DshManager state.
 * @param {{
 *   launch: { harnessRoot?: string, host: string, port: number, skipUserPlugins?: boolean, patchFiles?: string[] },
 *   config: { workspace: string, primaryRuntime?: string },
 *   options: { profile?: string, primaryRuntime?: string },
 *   env: Record<string, string | undefined>,
 *   harnessRootFallback: string,
 *   pnpmEntry: string | null,
 *   internalSecrets: Record<string, string>,
 *   onLog: (line: string, level: 'info' | 'error') => void,
 *   onExit: (info: { code: number | null, signal: string | null, output: string }) => void,
 * }} params
 */
function buildDesktopHostOptions(params) {
  const harnessRoot = params.launch.harnessRoot || params.harnessRootFallback;
  let primaryRuntime;
  if (params.options.primaryRuntime !== undefined) {
    primaryRuntime = params.options.primaryRuntime;
  } else if (params.config.primaryRuntime !== undefined) {
    primaryRuntime = params.config.primaryRuntime;
  } else if (typeof params.env.DSH_PRIMARY_RUNTIME === 'string') {
    primaryRuntime = params.env.DSH_PRIMARY_RUNTIME;
  }
  return {
    harnessRoot,
    workspace: params.config.workspace,
    profile: params.options.profile || 'web',
    patchFiles: Array.isArray(params.launch.patchFiles) ? params.launch.patchFiles : [],
    skipUserPlugins: Boolean(params.launch.skipUserPlugins),
    host: params.launch.host,
    port: params.launch.port,
    primaryRuntime,
    dshHome: params.env.DSH_HOME,
    pnpmEntry: params.pnpmEntry,
    internalSecrets: params.internalSecrets,
    env: params.env,
    onLog: params.onLog,
    onExit: params.onExit,
  };
}

module.exports = {
  DesktopHostProcess,
  DesktopHostFatalError,
  DesktopHostUncleanExitError,
  resolveWisleDesktopHostEntry,
  resolveDshAnchors,
  formatHostFailureMessage,
  formatHostFailureDetail,
  formatPluginSkipReason,
  buildDesktopHostOptions,
};
