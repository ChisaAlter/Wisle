'use strict';

/**
 * Zero-dependency shared structured logger for Wisle Node runtimes.
 * Supports scoped child loggers, standard levels, ISO timestamps,
 * automatic credential redaction, pluggable non-throwing sinks
 * (console, bounded ring buffer, optional rotating file), and an
 * `ignoreExpectedError` helper for documented ignored errors.
 */

const fs = require('node:fs');
const path = require('node:path');

/** @typedef {'debug' | 'info' | 'warn' | 'error' | 'silent'} LogLevel */

/**
 * @typedef {Object} LogEntry
 * @property {string} timestamp
 * @property {'debug' | 'info' | 'warn' | 'error'} level
 * @property {string} scope
 * @property {string} message
 * @property {Record<string, unknown> | undefined} [meta]
 */

/**
 * @typedef {((entry: LogEntry, formattedLine: string) => void) | { write: (entry: LogEntry, formattedLine: string) => void }} LogSink
 */

/** @type {Readonly<Record<LogLevel, number>>} */
const LOG_LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

// Matches SECRET_OPERAND in scripts/eslint-rules/index.mjs:L237.
const SECRET_KEY_RE = /(?:token|secret|password|cookie)$/i;
const INLINE_BEARER_RE = /(\bBearer\s+)[^\s,'"`]+/gi;
const INLINE_KV_SECRET_RE = /(\b[a-zA-Z0-9_-]*(?:token|secret|password|cookie)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const REDACTED = '[REDACTED]';
const MAX_REDACT_DEPTH = 6;
const DEFAULT_RING_MAX_ENTRIES = 200;
const DEFAULT_RING_MAX_BYTES = 64 * 1024;
const DEFAULT_FILE_MAX_BYTES = 1024 * 1024;
const DEFAULT_FILE_MAX_FILES = 3;

/**
 * @param {unknown} value
 * @returns {LogLevel}
 */
function normalizeLevel(value) {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'debug' || lower === 'info' || lower === 'warn' || lower === 'error' || lower === 'silent') {
      return lower;
    }
  }
  return 'info';
}

/**
 * @returns {LogLevel}
 */
function envLogLevel() {
  try {
    const raw = process.env.WISLE_LOG_LEVEL || process.env.DSH_LOG_LEVEL;
    return raw ? normalizeLevel(raw) : 'info';
  } catch {
    return 'info';
  }
}

/**
 * @param {string} text
 * @returns {string}
 */
function redactString(text) {
  return text
    .replace(INLINE_BEARER_RE, `$1${REDACTED}`)
    .replace(INLINE_KV_SECRET_RE, `$1${REDACTED}`);
}

/**
 * @param {Error} err
 * @param {WeakSet<object>} seen
 * @param {number} depth
 * @returns {Record<string, unknown>}
 */
function serializeError(err, seen, depth) {
  /** @type {Record<string, unknown>} */
  const out = {
    name: typeof err.name === 'string' ? err.name : 'Error',
    message: typeof err.message === 'string' ? redactString(err.message) : '',
  };
  const errRecord = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (err));
  if (errRecord.code !== undefined) {
    out.code = redactInternal(errRecord.code, seen, depth + 1);
  }
  if (typeof err.stack === 'string') {
    const firstLines = err.stack.split('\n').slice(0, 6).join('\n');
    out.stack = redactString(firstLines);
  }
  for (const key of Object.keys(errRecord)) {
    if (key === 'name' || key === 'message' || key === 'code' || key === 'stack') continue;
    out[key] = SECRET_KEY_RE.test(key) ? REDACTED : redactInternal(errRecord[key], seen, depth + 1);
  }
  return out;
}

/**
 * @param {unknown} value
 * @param {WeakSet<object>} seen
 * @param {number} depth
 * @returns {unknown}
 */
function redactInternal(value, seen, depth) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'symbol' || typeof value === 'function') return String(value);
  if (depth >= MAX_REDACT_DEPTH) return '[MaxDepth]';

  const obj = /** @type {object} */ (value);
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);

  try {
    if (obj instanceof Date) {
      return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
    }
    if (obj instanceof Error) {
      return serializeError(obj, seen, depth);
    }
    if (Buffer.isBuffer(obj)) {
      return `<Buffer length=${obj.length}>`;
    }
    if (Array.isArray(obj)) {
      return obj.map((item) => redactInternal(item, seen, depth + 1));
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    const record = /** @type {Record<string, unknown>} */ (obj);
    for (const key of Object.keys(record)) {
      if (SECRET_KEY_RE.test(key)) {
        out[key] = REDACTED;
      } else {
        let propVal;
        try {
          propVal = record[key];
        } catch {
          propVal = '[Unreadable]';
        }
        out[key] = redactInternal(propVal, seen, depth + 1);
      }
    }
    return out;
  } catch {
    return '[Unserializable]';
  } finally {
    seen.delete(obj);
  }
}

/**
 * Safely redact credential fields and inline secrets without throwing.
 * @param {unknown} value
 * @returns {unknown}
 */
function redactValue(value) {
  try {
    return redactInternal(value, new WeakSet(), 0);
  } catch {
    return '[Unserializable]';
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Normalize positional arguments after `message` into a structured metadata object.
 * @param {Record<string, unknown> | undefined} baseMeta
 * @param {unknown[]} args
 * @returns {Record<string, unknown> | undefined}
 */
function buildMeta(baseMeta, args) {
  /** @type {Record<string, unknown>} */
  const merged = baseMeta ? { ...baseMeta } : {};
  let hasKeys = Object.keys(merged).length > 0;

  if (args.length === 1) {
    const single = args[0];
    if (single instanceof Error) {
      merged.error = single;
      hasKeys = true;
    } else if (isPlainObject(single)) {
      Object.assign(merged, single);
      hasKeys = Object.keys(merged).length > 0;
    } else if (single !== undefined) {
      merged.detail = single;
      hasKeys = true;
    }
  } else if (args.length > 1) {
    /** @type {unknown[]} */
    const extras = [];
    for (const arg of args) {
      if (arg instanceof Error && merged.error === undefined) {
        merged.error = arg;
        hasKeys = true;
      } else if (isPlainObject(arg)) {
        Object.assign(merged, arg);
        hasKeys = true;
      } else if (arg !== undefined) {
        extras.push(arg);
      }
    }
    if (extras.length > 0) {
      merged.details = extras;
      hasKeys = true;
    }
  }

  if (!hasKeys) return undefined;
  const safe = redactValue(merged);
  return isPlainObject(safe) ? safe : { detail: safe };
}

/**
 * Format a redacted log entry into a single log line.
 * @param {LogEntry} entry
 * @returns {string}
 */
function formatLogEntry(entry) {
  const levelTag = entry.level.toUpperCase();
  const scopeTag = entry.scope ? ` [${entry.scope}]` : '';
  const base = `${entry.timestamp} [${levelTag}]${scopeTag} ${entry.message}`;
  if (!entry.meta) return base;
  try {
    return `${base} ${JSON.stringify(entry.meta)}`;
  } catch {
    return `${base} [UnserializableMeta]`;
  }
}

/**
 * Truncate a UTF-8 string to its last `maxBytes` bytes without splitting a code point.
 * @param {string} line
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8Suffix(line, maxBytes) {
  if (maxBytes <= 0) return '';
  const encoded = Buffer.from(line, 'utf8');
  if (encoded.length <= maxBytes) return line;
  let start = encoded.length - maxBytes;
  while (start < encoded.length && (encoded[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return encoded.subarray(start).toString('utf8');
}

/**
 * Bounded in-memory ring buffer sink (enforces both entry count and UTF-8 byte budget).
 * @param {{ maxEntries?: number, maxBytes?: number }} [options]
 */
function createRingBufferSink(options = {}) {
  const maxEntries = Number.isFinite(options.maxEntries)
    ? Math.max(0, Math.floor(/** @type {number} */ (options.maxEntries)))
    : DEFAULT_RING_MAX_ENTRIES;
  const maxBytes = Number.isFinite(options.maxBytes)
    ? Math.max(0, Math.floor(/** @type {number} */ (options.maxBytes)))
    : DEFAULT_RING_MAX_BYTES;

  /** @type {Array<{ entry: LogEntry, line: string, bytes: number }>} */
  let items = [];
  let totalBytes = 0;

  /**
   * @param {LogEntry} entry
   * @param {string} formattedLine
   */
  function write(entry, formattedLine) {
    if (maxEntries === 0 || maxBytes === 0) return;
    let line = String(formattedLine ?? '');
    let lineBytes = Buffer.byteLength(line, 'utf8');
    if (lineBytes > maxBytes) {
      line = truncateUtf8Suffix(line, maxBytes);
      lineBytes = Buffer.byteLength(line, 'utf8');
      items = [];
      totalBytes = 0;
    }
    if (!line) return;
    items.push({ entry, line, bytes: lineBytes });
    totalBytes += lineBytes;
    while (items.length > maxEntries || (items.length > 1 && totalBytes > maxBytes)) {
      const removed = items.shift();
      if (removed) totalBytes -= removed.bytes;
    }
  }

  return {
    write,
    /** @returns {string[]} */
    snapshot() {
      return items.map((item) => item.line);
    },
    /** @returns {LogEntry[]} */
    entries() {
      return items.map((item) => item.entry);
    },
    clear() {
      items = [];
      totalBytes = 0;
    },
    /** @returns {number} */
    size() {
      return items.length;
    },
    /** @returns {number} */
    byteLength() {
      return totalBytes;
    },
  };
}

/**
 * Terminal console sink. Resolves console methods dynamically on each write so
 * runtime/test spies on `console.warn`/`console.error` observe logged output.
 * @param {Console} [targetConsole]
 */
function createConsoleSink(targetConsole) {
  return {
    /**
     * @param {LogEntry} entry
     * @param {string} formattedLine
     */
    write(entry, formattedLine) {
      const target = targetConsole || globalThis.console;
      if (!target) return;
      const method = entry.level === 'error'
        ? 'error'
        : entry.level === 'warn'
          ? 'warn'
          : entry.level === 'debug'
            ? 'debug'
            : 'info';
      const fn = typeof target[method] === 'function' ? target[method] : target.log;
      if (typeof fn === 'function') {
        fn.call(target, formattedLine);
      }
    },
  };
}

/**
 * Optional rotating log file sink. Never throws on filesystem errors.
 * @param {{ filePath: string, maxBytes?: number, maxFiles?: number }} options
 */
function createRotatingFileSink(options) {
  const filePath = options && typeof options.filePath === 'string' ? options.filePath : '';
  const maxBytes = Number.isFinite(options?.maxBytes)
    ? Math.max(1024, Math.floor(/** @type {number} */ (options.maxBytes)))
    : DEFAULT_FILE_MAX_BYTES;
  const maxFiles = Number.isFinite(options?.maxFiles)
    ? Math.max(1, Math.floor(/** @type {number} */ (options.maxFiles)))
    : DEFAULT_FILE_MAX_FILES;

  /** @param {number} incomingBytes */
  function rotateIfNeeded(incomingBytes) {
    let currentSize = 0;
    try {
      currentSize = fs.statSync(filePath).size;
    } catch {
      currentSize = 0;
    }
    if (currentSize + incomingBytes <= maxBytes) return;
    for (let idx = maxFiles - 1; idx >= 1; idx -= 1) {
      const src = idx === 1 ? filePath : `${filePath}.${idx - 1}`;
      const dst = `${filePath}.${idx}`;
      try {
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      } catch {
        // Rotation is best-effort and must never throw.
      }
    }
  }

  return {
    /**
     * @param {LogEntry} _entry
     * @param {string} formattedLine
     */
    write(_entry, formattedLine) {
      if (!filePath) return;
      try {
        const line = `${formattedLine}\n`;
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
        fs.appendFileSync(filePath, line, 'utf8');
      } catch {
        // Disk errors must never interrupt app runtime.
      }
    },
  };
}

/**
 * @param {LogSink} sink
 * @param {LogEntry} entry
 * @param {string} formattedLine
 */
function invokeSinkSafely(sink, entry, formattedLine) {
  try {
    if (typeof sink === 'function') {
      sink(entry, formattedLine);
    } else if (sink && typeof sink.write === 'function') {
      sink.write(entry, formattedLine);
    }
  } catch {
    // Sink failures must never throw or interrupt callers.
  }
}

/**
 * Create a structured logger instance with pluggable sinks and child scoping.
 * @param {{
 *   scope?: string,
 *   level?: LogLevel,
 *   sinks?: LogSink[],
 *   meta?: Record<string, unknown>,
 *   now?: () => Date,
 * }} [options]
 */
function createLogger(options = {}) {
  /** @type {{ level: LogLevel, sinks: LogSink[], now: () => Date }} */
  const sharedState = {
    level: options.level ? normalizeLevel(options.level) : envLogLevel(),
    sinks: Array.isArray(options.sinks) ? [...options.sinks] : [createConsoleSink()],
    now: typeof options.now === 'function' ? options.now : () => new Date(),
  };

  /**
   * @param {string} scope
   * @param {Record<string, unknown> | undefined} baseMeta
   */
  function makeScoped(scope, baseMeta) {
    /**
     * @param {'debug' | 'info' | 'warn' | 'error'} level
     * @param {unknown} message
     * @param {unknown[]} args
     */
    function emit(level, message, args) {
      if (LOG_LEVELS[level] < LOG_LEVELS[sharedState.level]) return;
      let timestamp;
      try {
        timestamp = sharedState.now().toISOString();
      } catch {
        timestamp = new Date().toISOString();
      }
      const safeMessage = typeof message === 'string'
        ? redactString(message)
        : redactString(String(message ?? ''));
      const meta = buildMeta(baseMeta, args);
      /** @type {LogEntry} */
      const entry = meta
        ? { timestamp, level, scope, message: safeMessage, meta }
        : { timestamp, level, scope, message: safeMessage };
      const formattedLine = formatLogEntry(entry);
      for (const sink of sharedState.sinks) {
        invokeSinkSafely(sink, entry, formattedLine);
      }
    }

    return {
      scope,
      /** @param {unknown} message @param {...unknown} args */
      debug(message, ...args) { emit('debug', message, args); },
      /** @param {unknown} message @param {...unknown} args */
      info(message, ...args) { emit('info', message, args); },
      /** @param {unknown} message @param {...unknown} args */
      warn(message, ...args) { emit('warn', message, args); },
      /** @param {unknown} message @param {...unknown} args */
      error(message, ...args) { emit('error', message, args); },
      /**
       * Record an expected/benign error at debug level instead of swallowing silently.
       * @param {string} reason
       * @param {unknown} [error]
       * @param {Record<string, unknown>} [extraMeta]
       */
      ignoreExpectedError(reason, error, extraMeta) {
        /** @type {Record<string, unknown>} */
        const payload = { expectedReason: reason };
        if (error !== undefined) payload.error = error;
        if (isPlainObject(extraMeta)) Object.assign(payload, extraMeta);
        emit('debug', `ignored expected error: ${reason}`, [payload]);
      },
      /**
       * @param {string} childScope
       * @param {Record<string, unknown>} [extraMeta]
       */
      child(childScope, extraMeta) {
        const nextScope = scope && childScope ? `${scope}:${childScope}` : (childScope || scope);
        const nextMeta = baseMeta || extraMeta
          ? { ...(baseMeta || {}), ...(extraMeta || {}) }
          : undefined;
        return makeScoped(nextScope, nextMeta);
      },
      /** @param {LogLevel} nextLevel */
      setLevel(nextLevel) {
        sharedState.level = normalizeLevel(nextLevel);
      },
      /** @returns {LogLevel} */
      getLevel() {
        return sharedState.level;
      },
      /** @param {LogSink} sink */
      addSink(sink) {
        if (sink && !sharedState.sinks.includes(sink)) {
          sharedState.sinks.push(sink);
        }
      },
      /** @param {LogSink} sink */
      removeSink(sink) {
        const idx = sharedState.sinks.indexOf(sink);
        if (idx >= 0) sharedState.sinks.splice(idx, 1);
      },
    };
  }

  return makeScoped(options.scope || '', options.meta);
}

const defaultRingBuffer = createRingBufferSink();
const defaultRootLogger = createLogger({
  scope: '',
  sinks: [createConsoleSink(), defaultRingBuffer],
});

/**
 * Get a scoped child logger attached to the default process sinks (console + ring buffer).
 * @param {string} scope
 * @param {Record<string, unknown>} [meta]
 */
function getLogger(scope, meta) {
  return defaultRootLogger.child(scope, meta);
}

/**
 * Return the shared in-memory bounded ring buffer for main-process crash/boot diagnostics.
 */
function getMainLogBuffer() {
  return defaultRingBuffer;
}

/**
 * Configure the default process logger (level and/or optional rotating log file).
 * @param {{ level?: LogLevel, filePath?: string, maxBytes?: number, maxFiles?: number }} [options]
 */
function configureDefaultLogger(options = {}) {
  if (options.level) {
    defaultRootLogger.setLevel(options.level);
  }
  if (options.filePath) {
    defaultRootLogger.addSink(createRotatingFileSink({
      filePath: options.filePath,
      maxBytes: options.maxBytes,
      maxFiles: options.maxFiles,
    }));
  }
}

/**
 * Standalone helper for expected ignored errors in catch handlers.
 * Emits a structured debug entry through the shared logger and never throws.
 * @param {string} scope
 * @param {string} reason
 * @param {unknown} [error]
 * @param {Record<string, unknown>} [meta]
 */
function ignoreExpectedError(scope, reason, error, meta) {
  getLogger(scope).ignoreExpectedError(reason, error, meta);
}

module.exports = {
  LOG_LEVELS,
  SECRET_KEY_RE,
  configureDefaultLogger,
  createConsoleSink,
  createLogger,
  createRingBufferSink,
  createRotatingFileSink,
  formatLogEntry,
  getLogger,
  getMainLogBuffer,
  ignoreExpectedError,
  redactValue,
};
