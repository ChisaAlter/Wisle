'use strict';

const { z } = require('zod');
const { createCloudError } = require('../../crypto-envelope');
const { createInbox } = require('../../../shared/env-client/stream-mux');

const scope = {
  targetKey: z.string().regex(/^[a-f0-9]{64}$/),
  generationId: z.number().int().positive(),
  requestId: z.string().regex(/^[\w-]{1,96}$/),
};
const endpoint = z.string().regex(/^[\w$.-]+(?:\/[\w$.-]+)*$/).max(240);
const dataMessage = z.discriminatedUnion('action', [
  z.object({ ...scope, action: z.literal('rpc'), endpoint, payload: z.unknown() }).strict(),
  z.object({ ...scope, action: z.literal('bot'), method: endpoint, params: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ ...scope, action: z.literal('upload'),
    path: z.string().regex(/^\/?api\/session\/uploadFileBinary\?[^#\r\n]+$/).max(8192),
    body: z.instanceof(Uint8Array).refine((body) => body.byteLength <= 10 * 1024 * 1024),
  }).strict(),
  z.object({ ...scope, action: z.literal('open'), endpoint, payload: z.unknown(), duplex: z.boolean() }).strict(),
  z.object({ ...scope, action: z.literal('events'), lastEventId: z.string().max(256).nullable() }).strict(),
  z.object({ ...scope, action: z.literal('send'), done: z.boolean(), value: z.unknown().optional() }).strict(),
  z.object({ ...scope, action: z.literal('next') }).strict(),
  z.object({ ...scope, action: z.literal('cancel') }).strict(),
]);

/**
 * Pull stream items over the same authenticated IPC as unary calls. No URLs,
 * cookies, transport headers or upstream credentials cross the renderer boundary.
 * @typedef {import('../../../shared/env-client/environment-registry').EnvironmentClient} Client
 * @typedef {object} Request
 * @property {Client} client
 * @property {AbortController} controller
 * @property {AsyncIterator<unknown>} [iterator]
 * @property {ReturnType<typeof createInbox>} [uplink]
 * @property {boolean} [reading]
 * @property {boolean} [openEnded]
 * @property {NodeJS.Timeout} [timer]
 * @property {NodeJS.Timeout} [stallTimer]
 */
/** @param {{ idleTimeoutMs?: number, stallTimeoutMs?: number }} [options] */
function createDataRelay(options = {}) {
  const idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
  const stallTimeoutMs = options.stallTimeoutMs ?? 120_000;
  /** @type {Map<string,Request>} */
  const requests = new Map();

  /** @param {string} key @param {Request} req @param {Error} [abortReason] */
  function close(key, req, abortReason) {
    if (requests.get(key) !== req) return;
    requests.delete(key);
    clearTimeout(req.timer);
    clearTimeout(req.stallTimer);
    req.controller.abort(abortReason);
    req.uplink?.close();
    void req.iterator?.return?.().catch(() => {
      // The request has been removed and aborted. Late iterator errors have no consumer.
    });
  }

  /** @param {string} key @param {Request} req */
  function expireIdle(key, req) {
    clearTimeout(req.timer);
    req.timer = setTimeout(() => close(key, req), idleTimeoutMs);
    req.timer.unref();
  }

  /** @param {string} key @param {Request} req */
  async function next(key, req) {
    if (!req.iterator || req.reading) throw createCloudError('INVALID_STREAM_STATE', 'Stream has no readable item');
    clearTimeout(req.timer);
    clearTimeout(req.stallTimer);
    req.reading = true;
    /** @type {Promise<never> | null} */
    let stallReject = null;
    if (stallTimeoutMs > 0 && !req.openEnded) {
      stallReject = new Promise((_, reject) => {
        req.stallTimer = setTimeout(() => {
          const err = createCloudError('UPSTREAM_STREAM_STALLED', `Upstream stream stalled for ${stallTimeoutMs}ms`);
          close(key, req, err);
          reject(err);
        }, stallTimeoutMs);
        req.stallTimer.unref();
      });
    }
    try {
      const readPromise = req.iterator.next();
      const result = stallReject ? await Promise.race([readPromise, stallReject]) : await readPromise;
      clearTimeout(req.stallTimer);
      req.controller.signal.throwIfAborted();
      if (result.done) close(key, req);
      else expireIdle(key, req);
      return result;
    } catch (error) {
      clearTimeout(req.stallTimer);
      close(key, req);
      throw error;
    } finally {
      req.reading = false;
    }
  }

  /**
   * @param {string} key @param {Request} req @param {z.infer<typeof dataMessage>} message
   */
  async function start(key, req, message) {
    const { signal } = req.controller;
    const { client } = req;
    if (message.action === 'open' || message.action === 'events') {
      if (message.action === 'open' && message.duplex) req.uplink = createInbox();
      const stream = message.action === 'open'
        ? client.rpc.open('/api', message.endpoint, message.payload, signal, req.uplink)
        : client.streamBotsEvents({ signal, lastEventId: message.lastEventId });
      req.openEnded = true;
      req.iterator = stream[Symbol.asyncIterator]();
      expireIdle(key, req);
      return null;
    }
    if (message.action === 'rpc') return client.rpc.call('/api', message.endpoint, message.payload, signal);
    if (message.action === 'bot') return client.botsRpc(message.method, message.params, signal);
    if (message.action === 'upload') {
      const response = await client.fileUpload.fetch(message.path, {
        method: 'POST', signal, body: Buffer.from(message.body),
        headers: { 'Content-Type': 'application/octet-stream' },
      });
      return { status: response.status, body: await response.text() };
    }
    throw createCloudError('STREAM_CLOSED', 'Stream is no longer active');
  }

  /**
   * @param {ReturnType<typeof import('../../../shared/env-client').createEnvironmentRegistry>} registry
   * @param {unknown} raw
   */
  async function handle(registry, raw) {
    const parsed = dataMessage.safeParse(raw);
    if (!parsed.success) throw createCloudError('VALIDATION_ERROR', 'Invalid scoped RPC');
    const message = parsed.data;
    const { requestId, targetKey, generationId, action } = message;
    const key = `${targetKey}/${generationId}/${requestId}`;
    const existing = requests.get(key);
    if (action === 'cancel') {
      if (existing) close(key, existing);
      return null;
    }
    const client = registry.get(targetKey);
    if (!client || client.generationId !== generationId || (existing && existing.client !== client)) {
      if (existing) close(key, existing);
      throw createCloudError('CONNECTION_CHANGED', 'Target connection is no longer active');
    }
    if (existing) {
      if (action === 'next') return next(key, existing);
      if (action !== 'send' || !existing.uplink) throw createCloudError('REQUEST_CONFLICT', 'Request id is already in use');
      if (message.done) existing.uplink.close();
      else existing.uplink.push(message.value);
      return null;
    }
    if (requests.size >= 256) throw createCloudError('REQUEST_LIMIT', 'Too many active requests');
    /** @type {Request} */
    const req = { client, controller: new AbortController() };
    requests.set(key, req);
    try {
      const result = await start(key, req, message);
      if (registry.get(targetKey) !== client) throw createCloudError('CONNECTION_CHANGED', 'Target changed before reply');
      req.controller.signal.throwIfAborted();
      return result;
    } catch (error) {
      close(key, req);
      throw error;
    } finally {
      if (!req.iterator) close(key, req);
    }
  }

  return {
    handle,
    /** @param {ReturnType<typeof import('../../../shared/env-client').createEnvironmentRegistry>} [registry] */
    prune(registry) {
      for (const [key, req] of requests) {
        if (registry?.get(req.client.targetKey) !== req.client) close(key, req);
      }
    },
  };
}

module.exports = { createDataRelay };
