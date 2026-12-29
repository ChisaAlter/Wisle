'use strict';

// A queue belongs to one stream on one authenticated socket generation.
// A slow reader is closed instead of silently dropping history frames.
function createInbox() {
  /** @type {unknown[]} */
  const values = [];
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
      if (failure) values.length = 0;
      wake?.();
    },
    /** @param {unknown} value */
    push(value) {
      if (closed) return;
      if (values.length >= 1024) {
        this.close(new Error('Stream reader fell behind'));
        return;
      }
      values.push(value);
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      while (!closed || values.length) {
        if (values.length) yield values.shift();
        else await new Promise((done) => { wake = () => done(undefined); });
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

/** @param {()=>WebSocket} connect */
function createStreamMux(connect) {
  /** @type {Map<string,ReturnType<typeof createInbox>>} */
  const streams = new Map();
  /** @type {WebSocket|undefined} */
  let current;

  /** @param {unknown} [error] */
  function reset(error = new Error('Cloud stream closed')) {
    const socket = current;
    current = undefined;
    for (const inbox of streams.values()) inbox.close(error);
    streams.clear();
    socket?.close();
  }

  function getSocket() {
    if (current && current.readyState < 2) return current;
    if (current) reset();
    const socket = connect();
    current = socket;
    socket.addEventListener('message', (event) => {
      if (socket !== current) return;
      try {
        const frame = JSON.parse(String(event.data));
        const inbox = streams.get(frame.streamId);
        if (!inbox) return;
        if (frame.type === 'item') inbox.push(frame.value);
        else if (frame.type === 'end') inbox.close();
        else if (frame.type === 'error') inbox.close(Object.assign(
          new Error(frame.error?.message || 'Cloud stream failed'),
          { code: frame.error?.code ?? 'STREAM_FAILED', details: frame.error?.details ?? {} },
        ));
        else throw new Error('Unrecognized cloud stream message');
      } catch (error) {
        reset(error);
      }
    });
    socket.addEventListener('error', () => { if (current === socket) reset(new Error('Cloud socket failed')); });
    socket.addEventListener('close', () => { if (current === socket) reset(); });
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
    const inbox = createInbox();
    streams.set(streamId, inbox);
    /** @param {Record<string,unknown>} frame */
    const send = (frame) => {
      if (current === socket && socket.readyState === 1) socket.send(JSON.stringify({ ...frame, streamId }));
    };
    /** @type {(() => void)|undefined} */
    let stop;
    const start = () => {
      if (signal.aborted || current !== socket) return;
      send({ type: 'open', endpoint, payload });
      if (uplink) {
        stop = pump(uplink, (item) => send(item.done ? { type: 'end' } : { type: 'item', value: item.value }),
          (err) => inbox.close(err));
      }
    };
    const abort = () => inbox.close(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (socket.readyState === 1) start();
      else socket.addEventListener('open', start, { once: true });
      for await (const value of inbox) {
        signal.throwIfAborted();
        yield value;
      }
    } finally {
      signal.removeEventListener('abort', abort);
      socket.removeEventListener('open', start);
      stop?.();
      streams.delete(streamId);
      send({ type: 'cancel' });
    }
  }
  return { open, reset };
}

module.exports = { createInbox, createStreamMux, pump, wireId };
