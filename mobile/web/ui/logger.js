// In-place ESM browser logger adapter for the standalone mobile/web SPA
// (mirrors mobile/web/ui/dom.js and src/shared/browser-logger.js).

/** @typedef {'debug' | 'info' | 'warn' | 'error' | 'silent'} MobileLogLevel */

/**
 * @typedef {Object} MobileLogEntry
 * @property {string} timestamp
 * @property {'debug' | 'info' | 'warn' | 'error'} level
 * @property {string} scope
 * @property {string} message
 * @property {Record<string, unknown> | undefined} [meta]
 */

/**
 * @typedef {Object} MobileScopedLogger
 * @property {string} scope
 * @property {(message: unknown, ...args: unknown[]) => void} debug
 * @property {(message: unknown, ...args: unknown[]) => void} info
 * @property {(message: unknown, ...args: unknown[]) => void} warn
 * @property {(message: unknown, ...args: unknown[]) => void} error
 * @property {(reason: string, error?: unknown, meta?: Record<string, unknown>) => void} ignoreExpectedError
 * @property {(childScope: string, extraMeta?: Record<string, unknown>) => MobileScopedLogger} child
 * @property {(level: MobileLogLevel) => void} setLevel
 * @property {() => MobileLogLevel} getLevel
 */

/** @type {Readonly<Record<MobileLogLevel, number>>} */
const LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

const SECRET_KEY_RE = /(?:token|secret|password|cookie)$/i;
const INLINE_BEARER_RE = /(\bBearer\s+)[^\s,'"`]+/gi;
const INLINE_KV_SECRET_RE = /(\b[a-zA-Z0-9_-]*(?:token|secret|password|cookie)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const REDACTED = '[REDACTED]';
const MAX_DEPTH = 5;

/** @param {unknown} value @returns {MobileLogLevel} */
function normalizeLevel(value) {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'debug' || lower === 'info' || lower === 'warn' || lower === 'error' || lower === 'silent') {
      return lower;
    }
  }
  return 'info';
}

/** @param {string} text @returns {string} */
function redactString(text) {
  return text
    .replace(INLINE_BEARER_RE, `$1${REDACTED}`)
    .replace(INLINE_KV_SECRET_RE, `$1${REDACTED}`);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {Record<string, unknown>} record
 * @param {WeakSet<object>} seen
 * @param {number} depth
 * @returns {Record<string, unknown>}
 */
function redactObject(record, seen, depth) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of Object.keys(record)) {
    if (SECRET_KEY_RE.test(key)) {
      out[key] = REDACTED;
    } else {
      let propVal;
      try { propVal = record[key]; } catch { propVal = '[Unreadable]'; }
      out[key] = redactInternal(propVal, seen, depth + 1);
    }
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
  if (depth >= MAX_DEPTH) return '[MaxDepth]';

  const obj = /** @type {object} */ (value);
  if (seen.has(obj)) return '[Circular]';
  seen.add(obj);
  try {
    if (obj instanceof Date) {
      return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
    }
    if (obj instanceof Error) {
      return { name: obj.name || 'Error', message: redactString(obj.message || '') };
    }
    if (Array.isArray(obj)) {
      return obj.map((item) => redactInternal(item, seen, depth + 1));
    }
    return redactObject(/** @type {Record<string, unknown>} */ (obj), seen, depth);
  } catch {
    return '[Unserializable]';
  } finally {
    seen.delete(obj);
  }
}

/** @param {unknown} value @returns {unknown} */
export function redactValue(value) {
  try {
    return redactInternal(value, new WeakSet(), 0);
  } catch {
    return '[Unserializable]';
  }
}

/**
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
    if (single instanceof Error) { merged.error = single; hasKeys = true; }
    else if (isPlainObject(single)) { Object.assign(merged, single); hasKeys = Object.keys(merged).length > 0; }
    else if (single !== undefined) { merged.detail = single; hasKeys = true; }
  } else if (args.length > 1) {
    /** @type {unknown[]} */
    const extras = [];
    for (const arg of args) {
      if (arg instanceof Error && merged.error === undefined) { merged.error = arg; hasKeys = true; }
      else if (isPlainObject(arg)) { Object.assign(merged, arg); hasKeys = true; }
      else if (arg !== undefined) { extras.push(arg); }
    }
    if (extras.length > 0) { merged.details = extras; hasKeys = true; }
  }
  if (!hasKeys) return undefined;
  const safe = redactValue(merged);
  return isPlainObject(safe) ? safe : { detail: safe };
}

/** @param {MobileLogEntry} entry @returns {string} */
function formatEntry(entry) {
  const scopeTag = entry.scope ? ` [${entry.scope}]` : '';
  const base = `${entry.timestamp} [${entry.level.toUpperCase()}]${scopeTag} ${entry.message}`;
  if (!entry.meta) return base;
  try {
    return `${base} ${JSON.stringify(entry.meta)}`;
  } catch {
    return `${base} [UnserializableMeta]`;
  }
}

/** @param {MobileLogEntry} entry @param {string} line */
function browserConsoleSink(entry, line) {
  const target = globalThis.console;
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
    fn.call(target, line);
  }
}

/**
 * @param {{ scope?: string, level?: MobileLogLevel, sinks?: Array<unknown>, meta?: Record<string, unknown>, now?: () => Date }} [options]
 * @returns {MobileScopedLogger}
 */
export function createLogger(options = {}) {
  const state = {
    level: normalizeLevel(options.level),
    sinks: Array.isArray(options.sinks) ? [...options.sinks] : [browserConsoleSink],
    now: typeof options.now === 'function' ? options.now : () => new Date(),
  };

  /**
   * @param {string} scope
   * @param {Record<string, unknown> | undefined} baseMeta
   * @returns {MobileScopedLogger}
   */
  function makeScoped(scope, baseMeta) {
    /** @param {'debug' | 'info' | 'warn' | 'error'} level @param {unknown} message @param {unknown[]} args */
    function emit(level, message, args) {
      if (LEVELS[level] < LEVELS[state.level]) return;
      let timestamp;
      try { timestamp = state.now().toISOString(); } catch { timestamp = new Date().toISOString(); }
      const safeMessage = redactString(typeof message === 'string' ? message : String(message ?? ''));
      const meta = buildMeta(baseMeta, args);
      /** @type {MobileLogEntry} */
      const entry = meta
        ? { timestamp, level, scope, message: safeMessage, meta }
        : { timestamp, level, scope, message: safeMessage };
      const line = formatEntry(entry);
      for (const sink of state.sinks) {
        try {
          if (typeof sink === 'function') sink(entry, line);
          else if (sink && typeof (/** @type {{ write?: unknown }} */ (sink)).write === 'function') {
            (/** @type {{ write: (e: MobileLogEntry, l: string) => void }} */ (sink)).write(entry, line);
          }
        } catch {
          // Sink failures must never interrupt mobile web runtime.
        }
      }
    }

    return {
      scope,
      debug(message, ...args) { emit('debug', message, args); },
      info(message, ...args) { emit('info', message, args); },
      warn(message, ...args) { emit('warn', message, args); },
      error(message, ...args) { emit('error', message, args); },
      ignoreExpectedError(reason, error, extraMeta) {
        /** @type {Record<string, unknown>} */
        const payload = { expectedReason: reason };
        if (error !== undefined) payload.error = error;
        if (isPlainObject(extraMeta)) Object.assign(payload, extraMeta);
        emit('debug', `ignored expected error: ${reason}`, [payload]);
      },
      child(childScope, extraMeta) {
        const nextScope = scope && childScope ? `${scope}:${childScope}` : (childScope || scope);
        const nextMeta = baseMeta || extraMeta ? { ...(baseMeta || {}), ...(extraMeta || {}) } : undefined;
        return makeScoped(nextScope, nextMeta);
      },
      setLevel(nextLevel) { state.level = normalizeLevel(nextLevel); },
      getLevel() { return state.level; },
    };
  }

  return makeScoped(options.scope || '', options.meta);
}

const rootLogger = createLogger({ scope: '' });

/** @param {string} scope @param {Record<string, unknown>} [meta] */
export function getLogger(scope, meta) {
  return rootLogger.child(scope, meta);
}

/** @param {string} scope @param {string} reason @param {unknown} [error] @param {Record<string, unknown>} [meta] */
export function ignoreExpectedError(scope, reason, error, meta) {
  rootLogger.child(scope).ignoreExpectedError(reason, error, meta);
}
