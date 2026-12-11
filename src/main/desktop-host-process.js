'use strict';

/**
 * Parent controller for the Wisle thin-wrapper Host process using the official
 * @deepseek-ai/dsh-desktop-host IPC handshake and lifecycle protocol.
 */

const { randomBytes } = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { killProcessTree: defaultKillProcessTree, spawnTreeOptions } = require('../shared/process-tree');
const { INTERNAL_SECRETS_ENV } = require('../shared/secret');
const { DESKTOP_PACKAGES } = require('../shared/harness-desktop-forks');
const { missingDeclaredEntries } = require('./plugin-runtime-files');
const { createPackageDirFinder } = require('./desktop-plugin-runtime');
const {
  resolveDshInstallAnchor,
  resolveDshCliEntry,
  resolveDshWebDistIndex,
} = require('../shared/dsh-install-anchor');
const { resolveDesktopNodeBinDir } = require('./pnpm-runtime');

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
const POST_SHUTDOWN_EXIT_GRACE_MS = 2_000;
const CONTROL_REQUEST_TIMEOUT_MS = 5_000;
const FILE_DRAG_REQUEST_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_LINES = 80;
const BASE64URL_SECRET_RE = /^[A-Za-z0-9_-]{43}$/u;

const SENSITIVE_ENV_KEYS = new Set([
  INTERNAL_SECRETS_ENV,
  'DSH_DESKTOP_INSTALL_TOKEN',
  'DSHD_TASK_CONTROL_TOKEN',
  'DSHD_PLATFORM_TOKEN',
]);

/** Error raised when the Host child reports a structured fatal startup failure over IPC. */
class DesktopHostFatalError extends Error {
  /**
   * @param {string} hostMessage
   * @param {string} [diagnostic]
   */
  constructor(hostMessage, diagnostic = '') {
    super(diagnostic ? `${hostMessage}\n${diagnostic}` : hostMessage);
    this.name = 'DesktopHostFatalError';
    this.hostMessage = hostMessage;
    this.diagnostic = diagnostic;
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
    const status = signal ? `signal ${signal}` : `code ${code === null ? 'null' : code}`;
    super(output ? `Desktop host exited unexpectedly (${status}): ${output}` : `Desktop host exited unexpectedly (${status})`);
    this.name = 'DesktopHostUncleanExitError';
    this.code = code;
    this.signal = signal;
    this.output = output;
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
 * Resolve optional `node-bin` forwarder directory to prepend onto packageManager PATH.
 * @param {string | null | undefined} [harnessRoot]
 * @returns {string | undefined}
 */
function resolveNodeBinDir(harnessRoot) {
  const runtimeBin = resolveDesktopNodeBinDir();
  if (runtimeBin) return runtimeBin;
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'node-bin') : null,
    harnessRoot ? path.join(harnessRoot, 'apps', 'desktop', 'scripts', 'node-bin') : null,
    path.join(__dirname, '..', '..', 'scripts', 'node-bin'),
    path.join(__dirname, '..', '..', 'vendor', 'deepseek-harness', 'apps', 'desktop', 'scripts', 'node-bin'),
  ];
  return candidates.find((dir) => dir && fs.existsSync(dir)) || undefined;
}

/**
 * Format a compact failure summary preserving fatal diagnostics when present.
 * @param {unknown} error
 * @returns {string}
 */
function formatHostFailureMessage(error) {
  if (error instanceof DesktopHostFatalError) {
    return error.diagnostic ? `${error.hostMessage}\n${error.diagnostic}` : error.hostMessage;
  }
  return error instanceof Error ? error.message : String(error);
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

/** @param {string} rawUrl @param {string} expectedHost */
function parseOwnedHostUrl(rawUrl, expectedHost) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const allowed = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (expectedHost && expectedHost !== '0.0.0.0' && expectedHost !== '::') {
    allowed.add(expectedHost.replace(/^\[|\]$/g, '').toLowerCase());
  }
  if (!allowed.has(host) && !allowed.has(`[${host}]`)) return null;
  if (!parsed.port) return null;
  return parsed;
}

/** @param {Record<string, string | undefined> | undefined} sourceEnv */
function sanitizeChildEnv(sourceEnv) {
  /** @type {Record<string, string>} */
  const env = {};
  if (sourceEnv && typeof sourceEnv === 'object') {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (!SENSITIVE_ENV_KEYS.has(key) && typeof value === 'string') {
        env[key] = value;
      }
    }
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

/** @param {Record<string, string> | undefined} secrets */
function sanitizeInternalSecrets(secrets) {
  /** @type {Record<string, string>} */
  const clean = {};
  if (!secrets || typeof secrets !== 'object') return clean;
  for (const [key, value] of Object.entries(secrets)) {
    if (typeof value === 'string' && value.length > 0) clean[key] = value;
  }
  return clean;
}

/**
 * Attach newline-delimited stream forwarding and capture bounded output lines.
 * @param {import('node:stream').Readable | null} stream
 * @param {'info' | 'error'} level
 * @param {string[]} lines
 * @param {(line: string, level: 'info' | 'error') => void} [onLog]
 */
function attachLineCapture(stream, level, lines, onLog) {
  if (!stream) return;
  let buffer = '';
  const pushLine = (/** @type {string} */ line) => {
    const cleaned = line.replace(/\r$/, '');
    if (!cleaned) return;
    lines.push(cleaned);
    if (lines.length > MAX_OUTPUT_LINES) lines.shift();
    if (onLog) onLog(cleaned, level);
  };
  stream.on('data', (chunk) => {
    buffer += String(chunk);
    const parts = buffer.split('\n');
    buffer = parts.pop() || '';
    for (const part of parts) pushLine(part);
  });
  stream.on('end', () => {
    if (buffer) pushLine(buffer);
    buffer = '';
  });
}

/** @param {unknown} value */
function isValidLocalDragResource(value) {
  return isPlainObject(value) && typeof value.path === 'string' && typeof value.sha256 === 'string'
    && typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size >= 0;
}

/** Validates an incoming IPC control response payload. @param {Record<string, unknown>} message */
function parseControlReply(message) {
  if (typeof message.requestId !== 'number' || !Number.isSafeInteger(message.requestId)) return null;
  if (message.error !== undefined && typeof message.error !== 'string') return null;
  if (message.type === 'update-tasks') return typeof message.active === 'boolean' ? { requestId: message.requestId, payload: message } : null;
  if (message.type === 'quit-inspection') {
    return typeof message.activeTasks === 'boolean' && typeof message.scheduledTasks === 'boolean'
      ? { requestId: message.requestId, payload: message } : null;
  }
  if (message.type === 'file-drag-resource') {
    return message.resource === null || isValidLocalDragResource(message.resource)
      ? { requestId: message.requestId, payload: message } : null;
  }
  return null;
}

/**
 * Manages the lifecycle and IPC handshake of a spawned Wisle thin-wrapper Host process.
 */
class DesktopHostProcess extends EventEmitter {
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
   *   onPluginOperation?: (record: unknown) => void,
   *   onPlatformSession?: (session: unknown) => void,
   * }} options
   */
  constructor(options) {
    super();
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
    /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
    this._pendingRequests = new Map();
    this._nextRequestId = 1;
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
    attachLineCapture(child.stdout, 'info', this._outputLines, this.options.onLog);
    attachLineCapture(child.stderr, 'error', this._outputLines, this.options.onLog);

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
    this._handleAuxiliaryMessage(message);
  }

  /** @param {Record<string, unknown>} message */
  _handleAuxiliaryMessage(message) {
    if (message.type === 'plugin-operation') {
      this.emit('plugin-operation', message.record);
      if (this.options.onPluginOperation) this.options.onPluginOperation(message.record);
      return;
    }
    if (message.type === 'platform-session') {
      this.emit('platform-session', message.session);
      if (this.options.onPlatformSession) this.options.onPlatformSession(message.session);
      return;
    }
    const control = parseControlReply(message);
    if (!control) {
      this._failProtocol(`Unexpected IPC message type from desktop host: ${String(message.type)}`);
      return;
    }
    const pending = this._pendingRequests.get(control.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this._pendingRequests.delete(control.requestId);
    pending.resolve(control.payload);
  }

  _sendHandshake() {
    if (this._handshakeSent || !this.child || !this.child.connected) return;
    this._handshakeSent = true;
    this.child.send({ type: 'desktop-auth', secret: this._credential });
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
      nodeBinDir: this.options.nodeBinDir !== undefined ? this.options.nodeBinDir : resolveNodeBinDir(this.options.harnessRoot),
      internalSecrets: sanitizeInternalSecrets(this.options.internalSecrets),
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
    this._rejectPendingRequests(error);
    this._rejectStart(error);
  }

  /**
   * @param {number | null} code
   * @param {string | null} signal
   * @param {(info: { code: number | null, signal: string | null }) => void} resolveExit
   */
  _handleChildExit(code, signal, resolveExit) {
    const output = this._outputLines.join('\n');
    this._rejectPendingRequests(new DesktopHostUncleanExitError(code, signal, output));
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

  /** @param {Error} error */
  _rejectPendingRequests(error) {
    for (const [id, entry] of this._pendingRequests.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this._pendingRequests.delete(id);
    }
  }

  /**
   * @param {{ type: string, [key: string]: unknown }} payload
   * @param {{ timeoutMs?: number, signal?: AbortSignal, onAbort?: (requestId: number) => void }} [requestOptions]
   * @returns {Promise<any> & { requestId?: number }}
   */
  _sendControlRequest(payload, requestOptions) {
    const child = this.child;
    if (!child || !child.connected || this._stopping) return Promise.reject(new Error('Desktop host IPC channel is closed'));
    const requestId = this._nextRequestId++;
    const timeoutMs = Number(requestOptions?.timeoutMs) > 0 ? Number(requestOptions?.timeoutMs) : CONTROL_REQUEST_TIMEOUT_MS;
    const signal = requestOptions?.signal;
    /** @type {Promise<any> & { requestId?: number }} */
    const promise = new Promise((resolve, reject) => {
      const onAbort = signal ? () => { requestOptions?.onAbort?.(requestId); } : null;
      const cleanup = () => { if (signal && onAbort) signal.removeEventListener('abort', onAbort); };
      const timer = setTimeout(() => {
        cleanup(); this._pendingRequests.delete(requestId);
        reject(new Error(`Desktop host request ${payload.type} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this._pendingRequests.set(requestId, {
        resolve: (/** @type {unknown} */ v) => { cleanup(); resolve(v); },
        reject: (/** @type {unknown} */ e) => { cleanup(); reject(e); },
        timer,
      });
      if (signal && onAbort) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
      try { child.send({ ...payload, requestId }); } catch (error) {
        cleanup(); clearTimeout(timer); this._pendingRequests.delete(requestId); reject(error);
      }
    });
    promise.requestId = requestId;
    return promise;
  }

  /** @param {'inspect' | 'lock' | 'unlock'} action */
  updateTasks(action) { return this._sendControlRequest({ type: 'update-tasks', action }); }

  /** Inspect whether active or scheduled tasks would be interrupted on quit. */
  inspectQuit() { return this._sendControlRequest({ type: 'quit-inspection' }); }

  /** Authorize and hash a session-scoped local file for native drag-out. @param {string} address @param {{ signal?: AbortSignal }} [options] */
  requestFileDragResource(address, options) {
    return this._sendControlRequest({ type: 'file-drag-resource', address }, {
      timeoutMs: FILE_DRAG_REQUEST_TIMEOUT_MS, signal: options?.signal, onAbort: (requestId) => { this.cancelFileDrag(requestId); },
    });
  }

  /** Abort an in-flight `file-drag-resource` read on the Host. @param {number} requestId */
  cancelFileDrag(requestId) {
    if (!Number.isSafeInteger(requestId) || !this.child || !this.child.connected || this._stopping) return false;
    try { this.child.send({ type: 'file-drag-cancel', requestId }); return true; } catch { return false; }
  }

  /**
   * Request graceful IPC shutdown, escalating to `killProcessTree` if the timeout expires.
   * @param {boolean} [requireGraceful]
   * @returns {Promise<void>}
   */
  stop(requireGraceful = false) {
    if (this._stopPromise) return this._stopPromise;
    this._stopping = true;
    this._rejectPendingRequests(new Error('Desktop host is stopping'));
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
 *   onPluginOperation?: (record: unknown) => void,
 *   onPlatformSession?: (session: unknown) => void,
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
    ...(params.onPluginOperation ? { onPluginOperation: params.onPluginOperation } : {}),
    ...(params.onPlatformSession ? { onPlatformSession: params.onPlatformSession } : {}),
  };
}

/** @param {string} root */
function resolveForkProbeState(root) {
  const primaryAnchor = resolveDshInstallAnchor(root);
  if (!primaryAnchor) return null;
  const findPackageDir = createPackageDirFinder();
  const anchors = [primaryAnchor];
  for (const bundle of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']) {
    const dir = findPackageDir(primaryAnchor, bundle);
    if (dir) anchors.push(path.join(dir, 'package.json'));
  }
  return { findPackageDir, anchors };
}

/** @param {{ name: string }} pkg @param {string} dir @param {string} raw */
function collectForkMissing(pkg, dir, raw) {
  if (!dir) return [pkg.name];
  let manifest = null;
  try { manifest = JSON.parse(raw); } catch { /* reported below */ }
  return manifest ? missingDeclaredEntries(dir, manifest).map((rel) => `${pkg.name}/${rel}`) : [`${pkg.name}/package.json`];
}

/** @param {string} root */
function missingDesktopForkPackages(root) {
  const state = resolveForkProbeState(root);
  if (!state) return [];
  return DESKTOP_PACKAGES.flatMap((pkg) => {
    const dir = state.anchors.map((a) => state.findPackageDir(a, pkg.name)).find(Boolean) || '';
    let raw = '';
    try { if (dir) raw = fs.readFileSync(path.join(dir, 'package.json'), 'utf8'); } catch { /* reported below */ }
    return collectForkMissing(pkg, dir, raw);
  });
}

/** @param {string} root */
async function missingDesktopForkPackagesAsync(root) {
  if (!resolveDshInstallAnchor(root)) return [];
  const state = resolveForkProbeState(root);
  if (!state) return [];
  const missing = [];
  for (const pkg of DESKTOP_PACKAGES) {
    const dir = state.anchors.map((a) => state.findPackageDir(a, pkg.name)).find(Boolean) || '';
    let raw = '';
    try { if (dir) raw = await fs.promises.readFile(path.join(dir, 'package.json'), 'utf8'); } catch { /* reported below */ }
    missing.push(...collectForkMissing(pkg, dir, raw));
  }
  return missing;
}

module.exports = {
  DesktopHostProcess,
  DesktopHostFatalError,
  DesktopHostUncleanExitError,
  resolveWisleDesktopHostEntry,
  resolveDshAnchors,
  formatHostFailureMessage,
  buildDesktopHostOptions,
  missingDesktopForkPackages,
  missingDesktopForkPackagesAsync,
};
