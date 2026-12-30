'use strict';

const DEFAULT_INBOX_LIMIT = 4096;
const DEFAULT_MULTIPLEX_INBOX_LIMIT = 8192;

// A queue belongs to one stream on one authenticated socket generation.
// A slow reader is closed instead of silently dropping history frames.
/**
 * @param {{ maxSize?: number }} [options]
 */
function createInbox(options = {}) {
  const maxSize = Number.isSafeInteger(options.maxSize) && /** @type {number} */ (options.maxSize) > 0
    ? /** @type {number} */ (options.maxSize)
    : DEFAULT_INBOX_LIMIT;
  /** @type {unknown[]} */
  const values = [];
  let head = 0;
  /** @type {(() => void) | undefined} */
  let wake;
  let closed = false;
  /** @type {unknown} */
  let failure;
  return {
    /** @param {unknown} [reason] */
    close(reason) {
      if (closed) return;
      failure = reason;
      closed = true;
      if (failure) {
        values.length = 0;
        head = 0;
      }
      wake?.();
    },
    /** @param {unknown} value */
    push(value) {
      if (closed) return;
      if (values.length - head >= maxSize) {
        const err = /** @type {Error & { code?: string }} */ (new Error('Stream reader fell behind'));
        err.code = 'STREAM_BACKPRESSURE';
        this.close(err);
        return;
      }
      values.push(value);
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      while (!closed || head < values.length) {
        if (head < values.length) {
          const item = values[head];
          values[head] = undefined;
          head += 1;
          if (head === values.length) {
            values.length = 0;
            head = 0;
          } else if (head >= 1024 && head * 2 >= values.length) {
            values.splice(0, head);
            head = 0;
          }
          yield item;
        } else {
          await new Promise((done) => { wake = () => done(undefined); });
        }
      }
      if (failure) throw failure;
    },
  };
}

let sequence = 0;
function wireId() {
  return globalThis.crypto?.randomUUID?.() ?? `req-${Date.now()}-${++sequence}`;
}

/**
 * @param {AsyncIterable<unknown>} source
 * @param {(item:IteratorResult<unknown>)=>Promise<unknown>|void} send
 * @param {(error:unknown)=>void} fail
 */
function pump(source, send, fail) {
  const iterator = source[Symbol.asyncIterator]();
  let live = true;
  void (async () => {
    while (live) {
      const item = await iterator.next();
      if (!live) return;
      await send(item);
      if (item.done) return;
    }
  })().catch((error) => { if (live) fail(error); });
  return () => {
    live = false;
    void iterator.return?.().catch(() => {
      // The reader already cancelled. Do not replace its cancellation with a teardown error.
    });
  };
}

/**
 * @param {unknown} event
 * @param {boolean} sawError
 */
function makeCloseError(event, sawError) {
  const raw = /** @type {{ code?: unknown, reason?: unknown } | null | undefined} */ (event);
  const code = typeof raw?.code === 'number' ? raw.code : undefined;
  const reason = typeof raw?.reason === 'string' ? raw.reason : '';
  const message = reason
    ? `Cloud stream closed: ${reason}`
    : (sawError ? 'Cloud socket failed' : 'Cloud stream closed');
  const err = /** @type {Error & { closeCode?: number, closeReason?: string }} */ (new Error(message));
  if (code !== undefined) err.closeCode = code;
  if (code !== undefined || reason) err.closeReason = reason;
  return err;
}

/**
 * @param {()=>WebSocket} connect
 * @param {{ inboxLimit?: number }} [options]
 */
function createStreamMux(connect, options = {}) {
  const inboxLimit = Number.isSafeInteger(options.inboxLimit) && /** @type {number} */ (options.inboxLimit) > 0
    ? /** @type {number} */ (options.inboxLimit)
    : DEFAULT_MULTIPLEX_INBOX_LIMIT;
  /** @type {Map<string,{ inbox: ReturnType<typeof createInbox>, remoteClosed: boolean }>} */
  const streams = new Map();
  /** @type {WebSocket|undefined} */
  let current;

  /** @param {unknown} [error] */
  function reset(error = new Error('Cloud stream closed')) {
    const socket = current;
    current = undefined;
    for (const entry of streams.values()) entry.inbox.close(error);
    streams.clear();
    if (socket && socket.readyState !== 2 && socket.readyState !== 3) socket.close();
  }

  /** @param {WebSocket} socket */
  function closeIfIdle(socket) {
    if (current !== socket || streams.size > 0) return;
    current = undefined;
    if (socket.readyState !== 2 && socket.readyState !== 3) socket.close(1000, 'idle');
  }

  function getSocket() {
    if (current && current.readyState < 2) return current;
    if (current) reset();
    const socket = connect();
    let sawError = false;
    current = socket;
    socket.addEventListener('message', (event) => {
      if (socket !== current) return;
      /** @type {any} */
      let frame;
      try {
        frame = JSON.parse(String(event.data));
      } catch (error) {
        reset(error);
        return;
      }
      if (!frame || typeof frame !== 'object') {
        globalThis.console?.warn?.('[stream-mux] ignoring non-object cloud stream frame');
        return;
      }
      const entry = streams.get(frame.streamId);
      if (!entry) return;
      if (frame.type === 'item') entry.inbox.push(frame.value);
      else if (frame.type === 'end') {
        entry.remoteClosed = true;
        entry.inbox.close();
      } else if (frame.type === 'error') {
        entry.remoteClosed = true;
        entry.inbox.close(Object.assign(
          new Error(frame.error?.message || 'Cloud stream failed'),
          { code: frame.error?.code ?? 'STREAM_FAILED', details: frame.error?.details ?? {} },
        ));
      } else {
        const label = typeof frame.type === 'string' ? frame.type.slice(0, 64) : typeof frame.type;
        globalThis.console?.warn?.(`[stream-mux] ignoring unknown cloud stream frame type: ${label}`);
      }
    });
    socket.addEventListener('error', () => {
      // Preserve `current` so the subsequent 'close' event delivers close code/reason.
      if (current === socket) sawError = true;
    });
    socket.addEventListener('close', (event) => {
      if (current === socket) reset(makeCloseError(event, sawError));
    });
    return socket;
  }

  /**
   * @param {string} endpoint @param {unknown} payload @param {AbortSignal} signal
   * @param {AsyncIterable<unknown>} [uplink]
   */
  async function* open(endpoint, payload, signal, uplink) {
    signal.throwIfAborted();
    const socket = getSocket();
    const streamId = wireId();
    const entry = { inbox: createInbox({ maxSize: inboxLimit }), remoteClosed: false };
    streams.set(streamId, entry);
    /** @param {Record<string,unknown>} frame */
    const sendOrThrow = (frame) => {
      if (current !== socket || socket.readyState !== 1) {
        const err = /** @type {Error & { code?: string }} */ (
          new Error(`Cloud stream socket is not open (readyState=${socket.readyState})`)
        );
        err.code = 'STREAM_SOCKET_NOT_OPEN';
        throw err;
      }
      socket.send(JSON.stringify({ ...frame, streamId }));
    };
    /** @type {(() => void)|undefined} */
    let stop;
    const start = () => {
      if (signal.aborted || current !== socket || !streams.has(streamId)) return;
      try {
        sendOrThrow({ type: 'open', endpoint, payload });
        if (uplink) {
          stop = pump(uplink, (item) => sendOrThrow(item.done ? { type: 'end' } : { type: 'item', value: item.value }),
            (err) => entry.inbox.close(err));
        }
      } catch (err) {
        entry.inbox.close(err);
      }
    };
    const abort = () => entry.inbox.close(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (socket.readyState === 1) start();
      else socket.addEventListener('open', start, { once: true });
      for await (const value of entry.inbox) {
        signal.throwIfAborted();
        yield value;
      }
    } finally {
      signal.removeEventListener('abort', abort);
      socket.removeEventListener('open', start);
      stop?.();
      streams.delete(streamId);
      if (!entry.remoteClosed && current === socket && socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'cancel', streamId }));
      }
      closeIfIdle(socket);
    }
  }
  return { open, reset };
}

module.exports = { createInbox, createStreamMux, pump, wireId };
