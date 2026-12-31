'use strict';

const { randomUUID } = require('node:crypto');
const { createCloudError } = require('../crypto-envelope');
const { discover, infer, chatBody, isLoopbackBase } = require('./local');
const { createHarnessBridge } = require('./harness');
const { createLocalSharePreference } = require('./settings');

const OFFLINE = 'MODEL_SOURCE_OFFLINE';
const TIMEOUT = 'MODEL_RELAY_TIMEOUT';
const UNAVAILABLE = 'MODEL_UNAVAILABLE';
const FAILED = 'MODEL_PROVIDER_ERROR';
const messages = new Map([
  [OFFLINE, '来源设备当前离线'],
  [TIMEOUT, '来源设备响应超时，请稍后重试'],
  [UNAVAILABLE, '来源设备已无法提供此模型'],
  [FAILED, '来源设备上的模型服务暂不可用'],
  ['RATE_LIMITED', '当前请求较多，请稍后重试'],
  ['VALIDATION_ERROR', '模型请求内容不受支持'],
]);

/** @param {string} code */
function failure(code) {
  return createCloudError(messages.has(code) ? code : FAILED, messages.get(code) || '来源设备上的模型服务暂不可用');
}

/**
 * @typedef {{isEnabled:()=>boolean,isLocalOnlyProvider?:(base:string)=>boolean,subscribe:(fn:()=>void)=>()=>void}} Settings
 * @typedef {{origin:string,userId:string,spaceId:string}} Target
 * @typedef {Record<string,any>} Frame
 * @typedef {{signal?:AbortSignal,onDelta?:(delta:object)=>void}} CallOptions
 * @param {{dshHome:string,userDataDir?:string,primaryOrigin:string,getDaemonBaseUrl?:()=>string|null,getDaemonCookie?:()=>string,settings?:Settings}} options
 */
function createModelRelay(options) {
  /** @type {Settings | undefined} */
  let settings;
  /** @type {(()=>void) | undefined} */
  let unsubscribe;
  /** @type {{target:Target,deviceId:string,send:(frame:Frame)=>boolean} | undefined} */
  let connection;
  /** @type {NodeJS.Timeout | undefined} */
  let heartbeat;
  let published = false;
  let lastRouteScope = '';
  const sharePreference = createLocalSharePreference(options.userDataDir);
  const localShareEnabled = () => sharePreference.get();
  /** @type {Map<string,AbortController>} */
  const active = new Map();
  /** @type {Map<string,{receive:(frame:Frame)=>void,fail:(err:Error)=>void}>} */
  const pending = new Map();
  /** @type {Set<()=>void>} */
  const preferenceListeners = new Set();

  /** @type {any} */
  let api;
  const bridge = createHarnessBridge(options, (entry, payload, opts) => api.execute(entry, payload, opts));

  function stopPublishing() {
    clearInterval(heartbeat);
    heartbeat = undefined;
    published = false;
    for (const controller of active.values()) controller.abort();
    active.clear();
  }

  function failPending() {
    for (const call of [...pending.values()]) call.fail(failure(OFFLINE));
  }

  function localModels() {
    const config = settings;
    if (connection && localShareEnabled()) {
      try {
        const isLocal = (/** @type {string} */ base) => config?.isLocalOnlyProvider ? config.isLocalOnlyProvider(base) : isLoopbackBase(base);
        return discover(options.dshHome, connection.deviceId, isLocal);
      } catch {
        return new Map();
      }
    }
    return new Map();
  }

  function publish() {
    const route = connection;
    if (!route) return;
    if (!localShareEnabled()) {
      if (published || heartbeat) route.send({ type: 'modelRelayRegister', models: [] });
      stopPublishing();
      return;
    }
    published = true;
    heartbeat ??= setInterval(publish, 60_000).unref();
    const models = Array.from(localModels().values(), local => local.entry);
    route.send({ type: 'modelRelayRegister', models });
  }

  function disconnect() {
    if (published || heartbeat) connection?.send({ type: 'modelRelayRegister', models: [] });
    connection = undefined;
    stopPublishing();
    failPending();
  }

  /** @param {Target} target @param {string} deviceId @param {(frame:Frame)=>boolean} send */
  function connect(target, deviceId, send) {
    const routeScope = `${target.origin}:${target.userId}:${target.spaceId}:${deviceId}`;
    if (lastRouteScope && lastRouteScope !== routeScope) bridge.clear();
    disconnect();
    if (target.origin !== options.primaryOrigin || !target.userId || !target.spaceId || !deviceId) return;
    lastRouteScope = routeScope;
    connection = { target, deviceId, send };
    publish();
  }

  /** @param {Frame} frame */
  async function serve(frame) {
    const route = connection;
    const { requestId, targetDeviceId, actorUserId, spaceId, relayKey, modelId, payload } = frame;
    if (typeof requestId !== 'string' || !requestId || active.has(requestId)) return;
    if (!route || route.deviceId !== targetDeviceId || route.target.userId !== actorUserId ||
        route.target.spaceId !== spaceId) return;
    /** @param {Frame} fields */
    const reply = fields => route.send({ type: 'modelRelayResponse', requestId, ...fields });
    if (!localShareEnabled()) return reply({ done: true, error: OFFLINE });
    const local = localModels().get(relayKey);
    if (!local || local.entry.modelId !== modelId) return reply({ done: true, error: UNAVAILABLE });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    active.set(requestId, controller);
    let finished = false;
    try {
      await infer(local, payload, signal, (delta, done) => {
        signal.throwIfAborted();
        if (!reply({ delta, done })) throw failure(OFFLINE);
        if (done) finished = true;
      });
      if (!finished && !signal.aborted) reply({ done: true });
    } catch {
      if (!controller.signal.aborted) reply({ done: true, error: signal.aborted ? TIMEOUT : FAILED });
    } finally {
      if (active.get(requestId) === controller) active.delete(requestId);
    }
  }

  /** @param {Frame} frame */
  function receive(frame) {
    if (typeof frame.requestId !== 'string') return;
    if (frame.type === 'modelRelayRequest') void serve(frame);
    else pending.get(frame.requestId)?.receive(frame);
  }

  /** @param {Frame} fields @param {CallOptions} [opts] @returns {Promise<any>} */
  function request(fields, opts = {}) {
    return new Promise((resolve, reject) => {
      const route = connection;
      if (!route) return reject(failure(OFFLINE));
      const payload = fields.payload ? { ...fields.payload } : undefined;
      if (payload) payload.model = fields.modelId;
      if (payload && (!Array.isArray(payload.messages) || payload.messages.length === 0)) {
        return reject(failure('VALIDATION_ERROR'));
      }
      if (payload && JSON.stringify(payload).length > 3_500_000) {
        return reject(createCloudError(FAILED, '模型请求内容过大'));
      }
      const requestId = randomUUID();
      const list = fields.type === 'modelRelayList';
      const timer = setTimeout(() => fail(failure(TIMEOUT)), list ? 15_000 : 120_000);
      const cancel = () => fail(opts.signal?.reason || failure(OFFLINE));
      function cleanup() {
        pending.delete(requestId);
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', cancel);
      }
      /** @param {unknown} error */
      function fail(error) {
        cleanup();
        reject(error);
      }
      if (opts.signal?.aborted) return cancel();
      opts.signal?.addEventListener('abort', cancel, { once: true });
      pending.set(requestId, {
        fail,
        receive(frame) {
          if (frame.type !== (list ? 'modelRelayList' : 'modelRelayResponse')) return;
          if (frame.error) return fail(failure(frame.error));
          if (list) {
            cleanup();
            return resolve(Array.isArray(frame.models) ? frame.models.filter(
              (/** @type {Frame} */ m) => m?.execution === 'relay' && m.sourceDeviceId !== route.deviceId,
            ) : []);
          }
          if (fields.payload?.stream && frame.delta) {
            try { opts.onDelta?.(frame.delta); } catch (err) { return fail(err); }
          }
          if (frame.done) {
            cleanup();
            resolve(frame.delta);
          }
        },
      });
      try {
        if (!route.send({ requestId, ...fields, ...(payload ? { payload } : {}) })) fail(failure(OFFLINE));
      } catch {
        fail(failure(FAILED));
      }
    });
  }

  api = {
    connect, disconnect, receive,
    /** @param {Settings} config */
    bindSettings(config) {
      unsubscribe?.();
      unsubscribe = undefined;
      if (!config || typeof config.isEnabled !== 'function' || typeof config.subscribe !== 'function') {
        settings = undefined;
        return;
      }
      settings = config;
      unsubscribe = settings.subscribe(publish);
      publish();
    },
    dispose() {
      unsubscribe?.();
      preferenceListeners.clear();
      disconnect();
      bridge.dispose();
    },
    isEnabled: localShareEnabled,
    /** @param {boolean} value */
    async setEnabled(value) {
      const next = value === true;
      if (next === sharePreference.get()) return;
      sharePreference.set(next);
      publish();
      for (const listener of preferenceListeners) listener();
    },
    /** @param {()=>void} listener */
    subscribe(listener) {
      preferenceListeners.add(listener);
      return () => { preferenceListeners.delete(listener); };
    },
    list: () => connection ? request({ type: 'modelRelayList' }) : Promise.resolve([]),
    /** @param {Frame} entry @param {Frame} payload @param {CallOptions} [opts] */
    async execute(entry, payload, opts) {
      if (entry?.execution !== 'relay') throw failure(UNAVAILABLE);
      let body;
      try {
        body = chatBody(payload, entry.modelId);
      } catch {
        throw failure('VALIDATION_ERROR');
      }
      return request({
        type: 'modelRelayRequest', targetDeviceId: entry.sourceDeviceId, relayKey: entry.relayKey,
        modelId: entry.modelId, payload: body,
      }, opts);
    },
    /** @param {Frame} entry @returns {Promise<{provider:string,model:string}>} */
    async resolveHarnessRoute(entry) {
      if (entry?.execution !== 'relay' || !connection) throw failure(entry?.execution === 'relay' ? OFFLINE : UNAVAILABLE);
      const route = connection;
      const scope = `${route.target.origin}:${route.target.userId}:${route.target.spaceId}:${route.deviceId}`;
      const online = (await api.list()).find((/** @type {Frame} */ m) =>
        m.relayKey === entry.relayKey && m.sourceDeviceId === entry.sourceDeviceId && m.modelId === entry.modelId);
      if (!online || connection !== route) throw failure(OFFLINE);
      return bridge.resolve(online, scope);
    },
  };
  if (options.settings) api.bindSettings(options.settings);
  return api;
}

module.exports = { createModelRelay };
