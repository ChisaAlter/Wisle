'use strict';

const { wireId, pump } = require('./stream-mux');

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
function raceAbort(promise, signal) {
  if (signal.aborted) {
    void promise.catch(() => {
      // Caller already aborted; suppress late bridge rejection.
    });
    return Promise.reject(signal.reason ?? new Error('Stream aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => {
        // Suppress late rejection from the abandoned bridge call.
      });
      reject(signal.reason ?? new Error('Stream aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * @param {unknown} intent
 * @returns {'passive' | 'interactive' | undefined}
 */
function normalizeIntent(intent) {
  return intent === 'passive' || intent === 'interactive' ? intent : undefined;
}

/**
 * @param {Record<string, unknown>} message
 * @param {unknown} intent
 */
function withIntent(message, intent) {
  const valid = normalizeIntent(intent);
  return valid ? { ...message, intent: valid } : message;
}

const SAFE_UPLOAD_HEADER_NAMES = new Set([
  'content-type',
  'accept',
  'x-file-name',
  'x-upload-id',
  'x-content-sha256',
]);

/**
 * Filter upload headers to the exact non-credential allowlist accepted by `data-relay`'s `.strict()` schema.
 * @param {HeadersInit | undefined} rawHeaders
 * @returns {Record<string, string> | undefined}
 */
function extractSafeUploadHeaders(rawHeaders) {
  if (!rawHeaders) return undefined;
  /** @type {Record<string, string>} */
  const safe = {};
  const headers = new Headers(rawHeaders);
  for (const [name, value] of headers.entries()) {
    const lower = name.toLowerCase();
    if (SAFE_UPLOAD_HEADER_NAMES.has(lower) && value.length <= 512) {
      safe[lower] = value;
    }
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

/**
 * Requests are always scoped to one immutable route generation. A renderer
 * only receives decoded application values. The main process owns credentials.
 * @param {{dataRequest:(message:Record<string,unknown>)=>Promise<any>}} bridge
 * @param {{targetKey:string,generationId:number}} target
 * @returns {NonNullable<import('./environment-registry').EnvironmentClientRegistration['relay']>}
 */
function createDesktopRelay(bridge, { targetKey, generationId }) {
  /** @type {Set<AbortController>} */
  const streams = new Set();

  /** @param {string} requestId @param {Record<string,unknown>} message */
  async function invoke(requestId, message) {
    const reply = await bridge.dataRequest({ ...message, requestId, targetKey, generationId });
    if (reply?.ok !== true) {
      throw Object.assign(new Error(reply?.message || 'Connection unavailable'), { code: reply?.code || 'CLOUD_REQUEST_FAILED' });
    }
    return reply.value;
  }

  /** @param {string} id */
  function cancel(id) {
    void invoke(id, { action: 'cancel' }).catch(() => {
      // The caller already aborted. A disconnected bridge has no remaining request to cancel.
    });
  }

  /** @param {Record<string,unknown>} message @param {AbortSignal|null} [signal] */
  async function call(message, signal) {
    signal?.throwIfAborted();
    const id = wireId();
    const abort = () => cancel(id);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const result = await invoke(id, message);
      signal?.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  /**
   * @param {Record<string,unknown>} message
   * @param {AbortSignal} [signal]
   * @param {AsyncIterable<unknown>} [uplink]
   * @param {() => void} [onStart]
   */
  async function* open(message, signal, uplink, onStart) {
    signal?.throwIfAborted();
    const id = wireId();
    const controller = new AbortController();
    streams.add(controller);
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    controller.signal.addEventListener('abort', () => cancel(id), { once: true });
    let stop;
    try {
      await raceAbort(invoke(id, message), controller.signal);
      controller.signal.throwIfAborted();
      onStart?.();
      if (uplink) {
        stop = pump(uplink, (item) => invoke(id, { action: 'send', done: !!item.done, value: item.value }),
          (err) => controller.abort(err));
      }
      while (!controller.signal.aborted) {
        const item = await raceAbort(invoke(id, { action: 'next' }), controller.signal);
        controller.signal.throwIfAborted();
        if (item.done) return;
        yield item.value;
      }
    } finally {
      stop?.();
      controller.abort();
      signal?.removeEventListener('abort', abort);
      streams.delete(controller);
    }
  }

  return {
    rpc: {
      /**
       * @param {string} _channel
       * @param {string} endpoint
       * @param {unknown} [payload]
       * @param {AbortSignal} [signal]
       * @param {{ intent?: 'passive' | 'interactive' }} [options]
       */
      call: (_channel, endpoint, payload, signal, options) =>
        call(withIntent({ action: 'rpc', endpoint, payload }, options?.intent), signal),
      /**
       * @param {string} _channel
       * @param {string} endpoint
       * @param {unknown} payload
       * @param {AbortSignal} [signal]
       * @param {AsyncIterable<unknown>} [uplink]
       * @param {{ intent?: 'passive' | 'interactive' }} [options]
       */
      open: (_channel, endpoint, payload, signal, uplink, options) =>
        open(withIntent({ action: 'open', endpoint, payload, duplex: Boolean(uplink) }, options?.intent), signal, uplink),
      resetStreams() {
        for (const controller of streams) controller.abort();
        streams.clear();
      },
    },
    fileUpload: {
      async fetch(path, init = {}) {
        const body = new Uint8Array(await new Response(init.body).arrayBuffer());
        const headers = extractSafeUploadHeaders(init.headers);
        const result = await call(
          withIntent(
            { action: 'upload', path, body, ...(headers ? { headers } : {}) },
            /** @type {{ intent?: unknown }} */ (init).intent,
          ),
          init.signal,
        );
        return new Response(result.body, { status: result.status, headers: { 'Content-Type': 'application/json' } });
      },
    },
    /**
     * @param {string} method
     * @param {Record<string, unknown>} [params]
     * @param {AbortSignal} [signal]
     * @param {{ intent?: 'passive' | 'interactive' }} [options]
     */
    botsRpc: (method, params, signal, options) =>
      call(withIntent({ action: 'bot', method, params }, options?.intent), signal),
    streamBotsEvents: (options = {}) =>
      open(withIntent({ action: 'events', lastEventId: options.lastEventId ?? null }, /** @type {{ intent?: unknown }} */ (options).intent), options.signal),
    botsEvents(options = {}) {
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
      let last = options.lastEventId ?? null;
      let opened = false;
      const onStart = () => {
        if (opened || signal.aborted) return;
        opened = true;
        options.onOpen?.({ status: 200, headers: new Headers() });
      };
      const done = (async () => {
        try {
          for await (const event of open(
            withIntent({ action: 'events', lastEventId: last }, /** @type {{ intent?: unknown }} */ (options).intent),
            signal,
            undefined,
            onStart,
          )) {
            if (event.id != null) last = event.id;
            options.onEvent?.(event);
          }
        } catch (err) {
          if (signal.aborted) return;
          options.onError?.(err instanceof Error ? err : new Error(String(err)));
          throw err;
        }
      })();
      if (typeof options.onError === 'function') {
        done.catch(() => {
          // Callback-only callers receive failures through onError; awaiting `done` still rejects.
        });
      }
      return { close: () => controller.abort(), getLastEventId: () => last, done };
    },
  };
}

module.exports = { createDesktopRelay, extractSafeUploadHeaders };
