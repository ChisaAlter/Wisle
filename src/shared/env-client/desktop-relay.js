'use strict';

const { wireId, pump } = require('./stream-mux');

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
   * @param {Record<string,unknown>} message @param {AbortSignal} [signal]
   * @param {AsyncIterable<unknown>} [uplink]
   */
  async function* open(message, signal, uplink) {
    signal?.throwIfAborted();
    const id = wireId();
    const controller = new AbortController();
    streams.add(controller);
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    controller.signal.addEventListener('abort', () => cancel(id), { once: true });
    let stop;
    try {
      await invoke(id, message);
      controller.signal.throwIfAborted();
      if (uplink) {
        stop = pump(uplink, (item) => invoke(id, { action: 'send', done: !!item.done, value: item.value }),
          (err) => controller.abort(err));
      }
      while (!controller.signal.aborted) {
        const item = await invoke(id, { action: 'next' });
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
      call: (_channel, endpoint, payload, signal) => call({ action: 'rpc', endpoint, payload }, signal),
      open: (_channel, endpoint, payload, signal, uplink) =>
        open({ action: 'open', endpoint, payload, duplex: Boolean(uplink) }, signal, uplink),
      resetStreams() {
        for (const controller of streams) controller.abort();
        streams.clear();
      },
    },
    fileUpload: {
      async fetch(path, init = {}) {
        const body = new Uint8Array(await new Response(init.body).arrayBuffer());
        const result = await call({ action: 'upload', path, body }, init.signal);
        return new Response(result.body, { status: result.status, headers: { 'Content-Type': 'application/json' } });
      },
    },
    botsRpc: (method, params, signal) => call({ action: 'bot', method, params }, signal),
    streamBotsEvents: (options = {}) => open({ action: 'events', lastEventId: options.lastEventId ?? null }, options.signal),
    botsEvents(options = {}) {
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
      let last = options.lastEventId ?? null;
      const done = (async () => {
        try {
          let started = false;
          for await (const event of open({ action: 'events', lastEventId: last }, signal)) {
            if (!started) options.onOpen?.({ status: 200, headers: new Headers() });
            started = true;
            if (event.id != null) last = event.id;
            options.onEvent?.(event);
          }
        } catch (err) {
          if (signal.aborted) return;
          options.onError?.(err instanceof Error ? err : new Error(String(err)));
          throw err;
        }
      })();
      return { close: () => controller.abort(), getLastEventId: () => last, done };
    },
  };
}

module.exports = { createDesktopRelay };
