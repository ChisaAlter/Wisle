'use strict';

/**
 * Authenticated `fetch`-based SSE reader (replaces native `EventSource`).
 *
 * Pure browser + Node compatible CJS module (zero `zod`, zero Node-only deps).
 * Features:
 * - Sends custom `X-Wisle-Gateway-Token` and `Last-Event-ID` headers.
 * - Rejects forbidden token parameters in URL query strings (fail-closed).
 * - Spec-compliant WHATWG SSE framing: CRLF (`\r\n`), LF (`\n`), CR (`\r`)
 *   including split `\r` + `\n` across chunk boundaries, multi-line `data:`,
 *   `event:`, `id:`, `retry:`, comments (`:`), and leading UTF-8 BOM.
 * - Clean `AbortSignal` cancellation and explicit error propagation.
 */

const FORBIDDEN_SSE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'gateway_token',
  'auth',
  'auth_token',
  'authorization',
  'x-wisle-gateway-token',
]);

/**
 * @typedef {object} SseEventMessage
 * @property {string} event
 * @property {string} data
 * @property {string | null} id
 * @property {number | null} retry
 *
 * @typedef {object} FetchSseOptions
 * @property {string} url
 * @property {string} [gatewayToken]
 * @property {Record<string, string>} [headers]
 * @property {string | null} [lastEventId]
 * @property {AbortSignal} [signal]
 * @property {typeof fetch} [fetchImpl]
 * @property {(event: SseEventMessage) => void} [onEvent]
 * @property {(info: { status: number, headers: Headers }) => void} [onOpen]
 * @property {(error: Error) => void} [onError]
 */

/**
 * Coded error thrown on `fetch-sse` protocol, HTTP, or transport failures.
 */
class FetchSseError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ status?: number, statusText?: string, body?: string, cause?: unknown }} [meta]
   */
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'FetchSseError';
    this.code = code;
    this.status = meta.status ?? 0;
    this.statusText = meta.statusText ?? '';
    this.body = meta.body ?? '';
    if (meta.cause !== undefined) {
      this.cause = meta.cause;
    }
  }
}

/**
 * Fail closed if the caller placed a gateway/auth token in the SSE URL query string.
 * @param {string} rawUrl
 */
function assertNoQueryTokenInSseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl, 'http://127.0.0.1');
  } catch {
    throw new FetchSseError('SSE_INVALID_URL', `Invalid SSE URL: ${rawUrl}`);
  }
  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_SSE_QUERY_KEYS.has(key.toLowerCase())) {
      throw new FetchSseError(
        'SSE_TOKEN_IN_QUERY_FORBIDDEN',
        `Auth token query parameter "${key}" is forbidden in SSE URL; use X-Wisle-Gateway-Token header`,
      );
    }
  }
}

/**
 * Create a stateful WHATWG Server-Sent Events incremental parser.
 * Handles arbitrary chunk boundaries, CRLF/LF/CR newlines, UTF-8 BOM,
 * comments, multi-line `data:`, `event:`, `id:`, and `retry:`.
 */
function createSseParser() {
  let isFirstChunk = true;
  let lineBuffer = '';
  let pendingCr = false;

  /** @type {string[]} */
  let dataLines = [];
  let eventType = '';
  /** @type {string | null} */
  let lastEventId = null;
  let hasEventId = false;
  /** @type {number | null} */
  let retryMs = null;

  /**
   * Dispatch the currently buffered event if any `data:` lines were seen.
   * @param {SseEventMessage[]} out
   */
  function dispatchIfReady(out) {
    if (dataLines.length === 0) {
      eventType = '';
      retryMs = null;
      hasEventId = false;
      return;
    }
    out.push({
      event: eventType || 'message',
      data: dataLines.join('\n'),
      id: hasEventId ? lastEventId : lastEventId,
      retry: retryMs,
    });
    dataLines = [];
    eventType = '';
    retryMs = null;
    hasEventId = false;
  }

  /**
   * Process a single complete line (without trailing line terminator).
   * @param {string} line
   * @param {SseEventMessage[]} out
   */
  function processLine(line, out) {
    if (line === '') {
      dispatchIfReady(out);
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colonIdx = line.indexOf(':');
    let field = line;
    let value = '';
    if (colonIdx !== -1) {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
    }
    if (field === 'data') {
      dataLines.push(value);
    } else if (field === 'event') {
      eventType = value;
    } else if (field === 'id') {
      // Per WHATWG SSE spec, ignore id fields containing NUL (\0).
      if (!value.includes('\0')) {
        lastEventId = value;
        hasEventId = true;
      }
    } else if (field === 'retry') {
      if (/^\d+$/.test(value)) {
        const parsed = Number.parseInt(value, 10);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          retryMs = parsed;
        }
      }
    }
  }

  /**
   * Feed a decoded UTF-8 string chunk and return all completed SSE messages.
   * @param {string} chunk
   * @returns {SseEventMessage[]}
   */
  function feed(chunk) {
    /** @type {SseEventMessage[]} */
    const events = [];
    if (!chunk) return events;

    let text = chunk;
    if (isFirstChunk) {
      isFirstChunk = false;
      if (text.charCodeAt(0) === 0xFEFF) {
        text = text.slice(1);
      }
    }

    let start = 0;
    if (pendingCr) {
      pendingCr = false;
      if (text.startsWith('\n')) {
        start = 1;
      }
    }

    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\r' || ch === '\n') {
        lineBuffer += text.slice(start, i);
        processLine(lineBuffer, events);
        lineBuffer = '';
        if (ch === '\r') {
          if (i + 1 < text.length && text[i + 1] === '\n') {
            i += 1;
          } else if (i + 1 === text.length) {
            pendingCr = true;
          }
        }
        start = i + 1;
      }
    }
    if (start < text.length) {
      lineBuffer += text.slice(start);
    }
    return events;
  }

  /**
   * Flush trailing buffered line on clean EOF (only dispatches if a blank line
   * already terminated the event or if caller explicitly flushes trailing data).
   * @returns {SseEventMessage[]}
   */
  function flush() {
    /** @type {SseEventMessage[]} */
    const events = [];
    if (lineBuffer.length > 0) {
      processLine(lineBuffer, events);
      lineBuffer = '';
    }
    return events;
  }

  return {
    feed,
    flush,
    getLastEventId: () => lastEventId,
  };
}

/**
 * Convenience single-shot parser for complete SSE payloads (useful for tests & helpers).
 * @param {string} rawText
 * @returns {SseEventMessage[]}
 */
function parseSseChunk(rawText) {
  const parser = createSseParser();
  const events = parser.feed(rawText);
  events.push(...parser.flush());
  return events;
}

/**
 * Normalize an `AbortError` check across browser and Node runtimes.
 * @param {unknown} err
 * @returns {boolean}
 */
function isAbortError(err) {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String(/** @type {{ name?: unknown }} */ (err).name) : '';
  const code = 'code' in err ? String(/** @type {{ code?: unknown }} */ (err).code) : '';
  return name === 'AbortError' || code === 'ABORT_ERR';
}

/**
 * Build outgoing headers for an authenticated SSE `fetch()` request.
 * @param {FetchSseOptions} options
 * @returns {Record<string, string>}
 */
function buildSseRequestHeaders(options) {
  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'text/event-stream',
    'Cache-Control': 'no-cache',
  };
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      if (typeof v === 'string') headers[k] = v;
    }
  }
  if (typeof options.gatewayToken === 'string' && options.gatewayToken.length > 0) {
    headers['X-Wisle-Gateway-Token'] = options.gatewayToken;
  }
  if (typeof options.lastEventId === 'string' && options.lastEventId.length > 0) {
    headers['Last-Event-ID'] = options.lastEventId;
  }
  return headers;
}

/**
 * Open and validate an authenticated `text/event-stream` HTTP response.
 * Returns `null` when gracefully aborted via `options.signal`.
 * @param {FetchSseOptions} options
 * @returns {Promise<Response | null>}
 */
async function openSseResponse(options) {
  assertNoQueryTokenInSseUrl(options.url);
  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new FetchSseError('SSE_FETCH_UNAVAILABLE', 'fetch implementation is unavailable');
  }
  if (options.signal?.aborted) return null;

  /** @type {Response} */
  let res;
  try {
    res = await fetchFn(options.url, {
      method: 'GET',
      headers: buildSseRequestHeaders(options),
      signal: options.signal,
      cache: 'no-store',
    });
  } catch (err) {
    if (options.signal?.aborted || isAbortError(err)) return null;
    throw new FetchSseError('SSE_NETWORK_ERROR', err instanceof Error ? err.message : 'SSE fetch failed', { cause: err });
  }

  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch { body = ''; }
    throw new FetchSseError(
      'SSE_HTTP_ERROR',
      `SSE endpoint returned HTTP ${res.status} ${res.statusText || ''}`.trim(),
      { status: res.status, statusText: res.statusText || '', body },
    );
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    try { await res.body?.cancel?.(); } catch { /* ignore body cancel errors on invalid content-type */ }
    throw new FetchSseError(
      'SSE_INVALID_CONTENT_TYPE',
      `Expected text/event-stream Content-Type, received "${contentType || 'none'}"`,
      { status: res.status },
    );
  }
  return res;
}

/**
 * Async generator streaming authenticated SSE events over `fetch()` ReadableStream.
 * Propagates HTTP errors, invalid Content-Type, and transport errors cleanly;
 * terminates gracefully when `options.signal` is aborted.
 * @param {FetchSseOptions} options
 * @returns {AsyncGenerator<SseEventMessage, void, void>}
 */
async function* streamFetchSse(options) {
  const res = await openSseResponse(options);
  if (!res) return;
  options.onOpen?.({ status: res.status, headers: res.headers });

  if (!res.body || typeof res.body.getReader !== 'function') {
    throw new FetchSseError('SSE_NO_BODY_STREAM', 'SSE response is missing a readable body stream');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parser = createSseParser();

  const onAbort = () => {
    reader.cancel().catch(() => { /* ignore cancel errors when reader is already closed */ });
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        const trailing = decoder.decode();
        if (trailing) yield* parser.feed(trailing);
        yield* parser.flush();
        break;
      }
      if (value) {
        yield* parser.feed(decoder.decode(value, { stream: true }));
      }
    }
  } catch (err) {
    if (options.signal?.aborted || isAbortError(err)) return;
    throw new FetchSseError('SSE_STREAM_ERROR', err instanceof Error ? err.message : 'SSE stream read error', { cause: err });
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* lock already released */ }
  }
}

/**
 * Callback-driven authenticated `fetch` SSE controller with explicit `close()`
 * handle and `done` promise.
 * @param {FetchSseOptions} options
 */
function openFetchSse(options) {
  const localController = new AbortController();
  /** @type {string | null} */
  let lastEventId = options.lastEventId ?? null;

  const forwardAbort = () => localController.abort();
  if (options.signal) {
    if (options.signal.aborted) localController.abort();
    else options.signal.addEventListener('abort', forwardAbort, { once: true });
  }

  const done = (async () => {
    try {
      for await (const event of streamFetchSse({
        ...options,
        signal: localController.signal,
      })) {
        if (event.id !== null) lastEventId = event.id;
        options.onEvent?.(event);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new FetchSseError('SSE_UNKNOWN_ERROR', String(err));
      if (typeof options.onError === 'function') {
        options.onError(error);
      }
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', forwardAbort);
    }
  })();

  return {
    close: () => {
      localController.abort();
    },
    getLastEventId: () => lastEventId,
    done,
  };
}

module.exports = {
  FetchSseError,
  createSseParser,
  parseSseChunk,
  streamFetchSse,
  openFetchSse,
};
