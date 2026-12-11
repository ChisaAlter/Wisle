'use strict';

/**
 * Shared DSH host transport adapter contract (`start`, `stop`, `pid`, `onLog`, `onExit`)
 * unifying the bundled desktop-host IPC runtime (`DesktopHostAdapter`) and the external
 * `dsh`/`npx` CLI fallback runtime (`LegacyCliAdapter`).
 */

const { connectHost } = require('../shared/host-url');
const { attachLineStream } = require('./dsh-output-buffer');
const { trackManagedShell } = require('./dsh-win-process');
const {
  DesktopHostUncleanExitError,
  buildDesktopHostOptions,
} = require('./desktop-host-process');

const READY_TIMEOUT_MS = 180_000;

/** @param {string} value */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Readiness-line matcher for `dsh web: <url>`. Accepts loopback, localhost,
 * the configured host, and its connectable form instead of hardcoding loopback.
 * @param {string | undefined} host
 * @returns {RegExp}
 */
function readyUrlPattern(host) {
  const hosts = new Set(['127.0.0.1', 'localhost']);
  const configured = String(host || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (configured) {
    hosts.add(configured.includes(':') ? `[${configured}]` : configured);
  }
  hosts.add(connectHost(host).toLowerCase());
  const alternatives = [...hosts].map(escapeRegExp).join('|');
  return new RegExp(`dsh web:\\s*(https?:\\/\\/(?:${alternatives}):\\d+(?:\\/[^\\s]*)?)`, 'i');
}

/** Error raised when a legacy CLI child exits before reaching ready. */
class LegacyCliExitError extends Error {
  /**
   * @param {number | null} code
   * @param {string | null} signal
   */
  constructor(code, signal) {
    super(`dsh 进程结束（code ${code ?? 'null'}, signal ${signal || 'none'}）`);
    this.name = 'LegacyCliExitError';
    this.code = code;
    this.signal = signal;
  }
}

/**
 * Extract exit code and signal from a transport startup error when present.
 * @param {unknown} error
 * @returns {{ code: number | null, signal: string | null }}
 */
function extractTransportExitStatus(error) {
  if (error instanceof DesktopHostUncleanExitError || error instanceof LegacyCliExitError) {
    return { code: error.code ?? null, signal: error.signal ?? null };
  }
  return { code: null, signal: null };
}

/**
 * Transport adapter for the bundled `@deepseek-ai/dsh-desktop-host` IPC runtime.
 */
class DesktopHostAdapter {
  /**
   * @param {{
   *   launch: any,
   *   config: any,
   *   options: any,
   *   env: Record<string, string | undefined>,
   *   harnessRootFallback: string,
   *   pnpmEntry: string | null,
   *   internalSecrets: Record<string, string>,
   *   createDesktopHostProcess: (opts: any) => any,
   *   onLog?: (line: string, level?: 'info' | 'error') => void,
   *   onExit?: (info: { code: number | null, signal: string | null, output?: string }) => void,
   * }} params
   */
  constructor(params) {
    this._params = params;
    /** @type {any} */
    this._host = null;
    this._ended = false;
    this.label = 'desktop-host';
    this.isShell = false;
    /** @type {Array<(line: string, level?: 'info' | 'error') => void>} */
    this._logHandlers = params.onLog ? [params.onLog] : [];
    /** @type {Array<(info: { code: number | null, signal: string | null, output?: string }) => void>} */
    this._exitHandlers = params.onExit ? [params.onExit] : [];
  }

  /** @returns {number | null} */
  get pid() {
    return this._host && typeof this._host.pid === 'number' ? this._host.pid : null;
  }

  /** @returns {any} */
  get child() {
    return this._host?.child || null;
  }

  /** @returns {boolean} */
  get ended() {
    return this._ended;
  }

  /** @param {(line: string, level?: 'info' | 'error') => void} handler */
  onLog(handler) {
    this._logHandlers.push(handler);
  }

  /** @param {(info: { code: number | null, signal: string | null, output?: string }) => void} handler */
  onExit(handler) {
    this._exitHandlers.push(handler);
  }

  /** @returns {Promise<{ baseUrl: string, authenticationCookie: string }>} */
  start() {
    const emitLog = (/** @type {string} */ line, /** @type {'info' | 'error'} */ level) => {
      for (const fn of this._logHandlers) fn(line, level);
    };
    const emitExit = (/** @type {{ code: number | null, signal: string | null, output?: string }} */ info) => {
      this._ended = true;
      for (const fn of this._exitHandlers) fn(info);
    };
    this._host = this._params.createDesktopHostProcess(buildDesktopHostOptions({
      launch: this._params.launch,
      config: this._params.config,
      options: this._params.options,
      env: this._params.env,
      harnessRootFallback: this._params.harnessRootFallback,
      pnpmEntry: this._params.pnpmEntry,
      internalSecrets: this._params.internalSecrets,
      onLog: emitLog,
      onExit: emitExit,
    }));
    return Promise.resolve(this._host.start()).then((ready) => ({
      baseUrl: ready.baseUrl,
      authenticationCookie: ready.authenticationCookie || '',
    }));
  }

  /** @param {boolean} [requireGraceful] */
  async stop(requireGraceful = false) {
    if (!this._host) return;
    await this._host.stop(requireGraceful);
  }
}

/**
 * Transport adapter for external `dsh` / `npx` CLI fallback launches.
 */
class LegacyCliAdapter {
  /**
   * @param {{
   *   launch: any,
   *   config: any,
   *   env: Record<string, string | undefined>,
   *   expectedUrl: string,
   *   isCurrent: () => boolean,
   *   cancelledError: () => Error,
   *   spawnHarness: (cmd: string, args: string[], opts: any) => any,
   *   isReachable: (url: string, guard: () => boolean) => Promise<boolean>,
   *   sleep: (ms: number) => Promise<unknown>,
   *   stopOwnedProcess: (pid: number, context?: any) => Promise<void>,
   *   isSafeToKill: (pid: number, run?: any, context?: any) => Promise<boolean>,
   *   shellPids: Map<number, string>,
   *   onWebReady?: (baseUrl: string) => void,
   *   onLog?: (line: string, level?: 'info' | 'error') => void,
   *   onExit?: (info: { code: number | null, signal: string | null, error?: Error, message?: string }) => void,
   * }} params
   */
  constructor(params) {
    this._params = params;
    /** @type {any} */
    this._child = null;
    this._isShell = false;
    this._ready = false;
    this._webReady = false;
    this._stopping = false;
    this._ended = false;
    this._reportedRuntimeFailure = false;
    this._announcedUrl = '';
    this._lastError = '';
    /** @type {Promise<void> | null} */
    this._stopPromise = null;
    /** @type {(() => void) | null} */
    this._readyWaker = null;
    this.label = 'dsh';
    /** @type {Array<(line: string, level?: 'info' | 'error') => void>} */
    this._logHandlers = params.onLog ? [params.onLog] : [];
    /** @type {Array<(info: { code: number | null, signal: string | null, error?: Error, message?: string }) => void>} */
    this._exitHandlers = params.onExit ? [params.onExit] : [];
  }

  /** @returns {number | null} */
  get pid() {
    return this._child && typeof this._child.pid === 'number' ? this._child.pid : null;
  }

  /** @returns {any} */
  get child() {
    return this._child;
  }

  /** @returns {boolean} */
  get isShell() {
    return this._isShell;
  }

  /** @returns {boolean} */
  get ended() {
    return this._ended;
  }

  /** @param {(line: string, level?: 'info' | 'error') => void} handler */
  onLog(handler) {
    this._logHandlers.push(handler);
  }

  /** @param {(info: { code: number | null, signal: string | null, error?: Error, message?: string }) => void} handler */
  onExit(handler) {
    this._exitHandlers.push(handler);
  }

  /** @returns {Promise<{ baseUrl: string, authenticationCookie: string }>} */
  start() {
    const { launch, config, env, expectedUrl } = this._params;
    const child = this._params.spawnHarness(launch.command, launch.args, {
      cwd: config.workspace,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this._child = child;
    this._isShell = trackManagedShell(this._params.shellPids, child, launch.command);
    this._attachOutput(child, launch.host);

    return new Promise((resolve, reject) => {
      let settled = false;
      /** @param {{ baseUrl: string, authenticationCookie: string }} value */
      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        this._ready = true;
        resolve(value);
      };
      /** @param {Error} error */
      const settleReject = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      child.on('error', (/** @type {any} */ error) => this._handleChildError(error, settleReject));
      child.on('exit', (/** @type {number | null} */ code, /** @type {string | null} */ signal) => {
        this._handleChildExit(code, signal, settleReject);
      });

      this._waitUntilReady(expectedUrl, child).then(
        (baseUrl) => settleResolve({ baseUrl, authenticationCookie: '' }),
        (error) => settleReject(error),
      );
    });
  }

  /** @param {any} child @param {string} host */
  _attachOutput(child, host) {
    const pattern = readyUrlPattern(host);
    /** @param {string} line */
    const onLine = (line) => {
      for (const fn of this._logHandlers) fn(line, 'info');
      const match = line.match(pattern);
      if (!match) return;
      const url = new URL(match[1]);
      url.hostname = connectHost(url.hostname);
      this._announcedUrl = url.toString().replace(/\/$/, '');
      this._webReady = true;
      this._params.onWebReady?.(this._announcedUrl);
      this._readyWaker?.();
    };
    attachLineStream(child.stdout, onLine);
    attachLineStream(child.stderr, onLine);
  }

  /** @param {any} error @param {(error: Error) => void} settleReject */
  _handleChildError(error, settleReject) {
    this._ended = true;
    const err = error instanceof Error ? error : new Error(String(error));
    this._lastError = err.message;
    this._readyWaker?.();
    if (!this._ready) {
      settleReject(err);
      return;
    }
    if (!this._stopping && !this._reportedRuntimeFailure) {
      this._reportedRuntimeFailure = true;
      for (const fn of this._exitHandlers) fn({ code: null, signal: null, error: err, message: err.message });
    }
  }

  /** @param {number | null} code @param {string | null} signal @param {(error: Error) => void} settleReject */
  _handleChildExit(code, signal, settleReject) {
    this._ended = true;
    this._readyWaker?.();
    if (!this._ready) {
      if (!this._stopping) settleReject(new LegacyCliExitError(code, signal));
      return;
    }
    if (!this._stopping && !this._reportedRuntimeFailure) {
      this._reportedRuntimeFailure = true;
      for (const fn of this._exitHandlers) fn({ code, signal });
    }
  }

  /** @param {string} expectedUrl @param {any} child */
  async _waitUntilReady(expectedUrl, child) {
    const started = Date.now();
    const stillCurrent = () => !this._stopping && this._params.isCurrent() && this._child === child;
    while (true) {
      if (!stillCurrent()) throw this._params.cancelledError();
      if (child.exitCode !== null) {
        throw new Error(this._lastError || `dsh 已退出（code ${child.exitCode}）`);
      }
      const target = this._announcedUrl || expectedUrl;
      if (this._webReady && await this._params.isReachable(target, stillCurrent)) {
        if (!stillCurrent()) throw this._params.cancelledError();
        return target;
      }
      if (Date.now() - started >= READY_TIMEOUT_MS) {
        throw new Error('启动超时。若本机已安装 dsh，检查端口占用；否则确认 npx 能运行 @deepseek-ai/dsh。');
      }
      await this._sleepUntilReady(400);
    }
  }

  /** @param {number} ms */
  _sleepUntilReady(ms) {
    if (this._webReady) return this._params.sleep(ms);
    return new Promise((resolve) => {
      const done = () => {
        if (this._readyWaker === done) this._readyWaker = null;
        resolve(undefined);
      };
      this._readyWaker = done;
      Promise.resolve(this._params.sleep(ms)).then(done, done);
    });
  }

  stop() {
    if (this._stopPromise) return this._stopPromise;
    this._stopping = true;
    this._readyWaker?.();
    const run = Promise.resolve().then(async () => {
      try {
        const child = this._child;
        if (!child?.pid) return;
        /** @type {Record<string, unknown>} */
        let stopContext = { directChild: true };
        if (process.platform !== 'win32') {
          const safeBeforeTerm = await this._params.isSafeToKill(child.pid, undefined, stopContext);
          const exited = new Promise((resolve) => { child.once?.('exit', resolve); });
          try { child.kill('SIGTERM'); } catch { /* Tree cleanup below owns the stop result. */ }
          await Promise.race([exited, this._params.sleep(800)]);
          if (safeBeforeTerm) stopContext = { ...stopContext, preverifiedGroup: true };
        }
        await this._params.stopOwnedProcess(child.pid, stopContext);
      } catch (error) {
        if (this._stopPromise === run) this._stopPromise = null;
        throw error;
      }
    });
    this._stopPromise = run;
    return run;
  }
}

/**
 * Select the appropriate host transport adapter for a resolved launch plan.
 * @param {{
 *   launch: any,
 *   config: any,
 *   options: any,
 *   env: Record<string, string | undefined>,
 *   expectedUrl: string,
 *   harnessRootFallback: string,
 *   pnpmEntry: string | null,
 *   internalSecrets: Record<string, string>,
 *   createDesktopHostProcess: (opts: any) => any,
 *   isCurrent: () => boolean,
 *   cancelledError: () => Error,
 *   spawnHarness: (cmd: string, args: string[], opts: any) => any,
 *   isReachable: (url: string, guard: () => boolean) => Promise<boolean>,
 *   sleep: (ms: number) => Promise<unknown>,
 *   stopOwnedProcess: (pid: number, context?: any) => Promise<void>,
 *   isSafeToKill: (pid: number, run?: any, context?: any) => Promise<boolean>,
 *   shellPids: Map<number, string>,
 *   onWebReady?: (baseUrl: string) => void,
 * }} params
 * @returns {DesktopHostAdapter | LegacyCliAdapter}
 */
function createHostTransport(params) {
  if (params.launch.mode === 'desktop-host') {
    return new DesktopHostAdapter(params);
  }
  return new LegacyCliAdapter(params);
}

module.exports = {
  DesktopHostAdapter,
  LegacyCliAdapter,
  createHostTransport,
  readyUrlPattern,
  extractTransportExitStatus,
};
