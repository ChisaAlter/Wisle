'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { randomBytes, createHash } = require('node:crypto');
const { constantTimeEqual } = require('../../shared/secret');
const { createCloudError } = require('../crypto-envelope');

const apiKeyEnv = `WISLE_RELAY_${randomBytes(12).toString('hex').toUpperCase()}`;
const token = randomBytes(32).toString('base64url');

/** @param {NodeJS.ProcessEnv} env */
function attachRelayCredential(env) {
  env[apiKeyEnv] = token;
}

/**
 * @typedef {Record<string,any>} Entry
 * @typedef {{getDaemonBaseUrl?:()=>string|null,getDaemonCookie?:()=>string}} Daemon
 * @typedef {(entry:Entry,payload:Entry,opts:import('./index').CallOptions)=>Promise<any>} Execute
 */
let mutationQueue = Promise.resolve();
/** @type {Map<string, number>} */
const liveProviders = new Map();
/** @type {Set<string>} */
const reconciledDaemons = new Set();

/** @param {Daemon} options */
function daemonUrl(options) {
  return require('../cloud-v2/device-tunnel/device-rpc-handler').assertLoopbackBaseUrl(options.getDaemonBaseUrl?.());
}

/** @param {Daemon} options @param {any} ns */
async function readProvidersNs(options, ns = 'llm-pi-ai') {
  const { callLocalHarnessRpc } = require('../cloud-v2/device-tunnel/device-rpc-handler');
  const settings = await callLocalHarnessRpc({
    baseUrl: daemonUrl(options), cookie: options.getDaemonCookie?.() || '', method: 'settings/describe', args: {},
  });
  const namespaces = Array.isArray(settings.namespaces) ? settings.namespaces : [];
  const row = namespaces.find(item => item.ns === ns);
  if (!row || !Number.isInteger(row.revision)) throw createCloudError('MODEL_UNAVAILABLE', '暂时无法使用此模型');
  return row;
}

/** @param {Daemon} options @param {(ns:any)=>Array<{op:string,path:string[],value?:any}>} buildOps @param {()=>void} [onSuccess] */
function runMutation(options, buildOps, onSuccess) {
  const task = mutationQueue.then(async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const ns = await readProvidersNs(options);
      const ops = buildOps(ns);
      if (ops.length === 0) return;
      try {
        const { callLocalHarnessRpc } = require('../cloud-v2/device-tunnel/device-rpc-handler');
        await callLocalHarnessRpc({
          baseUrl: daemonUrl(options), cookie: options.getDaemonCookie?.() || '',
          method: 'settings/mutate', args: { ns: 'llm-pi-ai', expectedRevision: ns.revision, ops },
        });
        onSuccess?.();
        return;
      } catch (err) {
        if (/** @type {any} */ (err)?.code !== 'settings/conflict' || attempt === 2) throw err;
      }
    }
  });
  mutationQueue = task.catch(() => { /* keep mutation queue alive after a failed caller operation */ });
  return task;
}

/** @param {Daemon} options @param {string} provider */
async function removeProvider(options, provider) {
  await runMutation(options, ns => {
    const present = ns.user?.providers || ns.value?.providers || {};
    return present[provider] && !liveProviders.has(provider) ? [{ op: 'unset', path: ['providers', provider] }] : [];
  });
}

/** @param {Daemon} options @param {string} provider @param {Entry} profile */
async function upsertProvider(options, provider, profile) {
  const scopeKey = daemonUrl(options);
  const firstSync = !reconciledDaemons.has(scopeKey);
  await runMutation(options, ns => {
    const ops = /** @type {Array<{op:string,path:string[],value?:any}>} */ ([{ op: 'set', path: ['providers', provider], value: profile }]);
    if (!firstSync) return ops;
    const stored = ns.user?.providers || ns.value?.providers || {};
    for (const key of Object.keys(stored)) {
      if (key.startsWith('wisle-relay-') && !liveProviders.has(key)) {
        ops.push({ op: 'unset', path: ['providers', key] });
      }
    }
    return ops;
  }, () => { if (firstSync) reconciledDaemons.add(scopeKey); });
}

/** @param {http.IncomingMessage} req */
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

/** @param {Daemon} options @param {Execute} execute */
function createHarnessBridge(options, execute) {
  /** @type {Map<string,Entry>} */
  const routes = new Map();
  const handles = new Set();
  /** @type {http.Server | undefined} */
  let server;
  /** @type {Promise<number> | undefined} */
  let listening;
  let generation = 0;

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  async function handle(req, res) {
    const entry = routes.get(req.url || '');
    if (!entry || req.method !== 'POST' || req.headers.origin ||
        !constantTimeEqual(req.headers.authorization || '', `Bearer ${token}`)) {
      res.writeHead(403).end();
      return;
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const body = await readBody(req);
      if (entry !== routes.get(req.url || '') || body.model !== entry.modelId) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', body.stream ? 'text/event-stream' : 'application/json');
      const completion = await execute(entry, body, {
        signal: controller.signal,
        onDelta: delta => res.write(`data: ${JSON.stringify(delta)}\n\n`),
      });
      res.end(body.stream ? 'data: [DONE]\n\n' : JSON.stringify(completion));
    } catch (err) {
      const fault = /** @type {Error & {code?:string}} */ (err);
      const known = fault.code && ['MODEL_SOURCE_OFFLINE', 'MODEL_RELAY_TIMEOUT', 'MODEL_PROVIDER_ERROR', 'MODEL_UNAVAILABLE'].includes(fault.code);
      const error = JSON.stringify({ error: known ? { code: fault.code, message: fault.message } : { message: '模型请求失败' } });
      if (res.headersSent) res.end(`data: ${error}\n\n`);
      else res.writeHead(502, { 'Content-Type': 'application/json' }).end(error);
    }
  }

  async function listen() {
    const httpServer = http.createServer(handle);
    server = httpServer;
    httpServer.listen(0, '127.0.0.1');
    await once(httpServer, 'listening');
    const address = httpServer.address();
    if (!address || typeof address === 'string' || server !== httpServer) {
      httpServer.close();
      throw createCloudError('MODEL_SOURCE_OFFLINE', '来源设备当前离线');
    }
    return address.port;
  }

  /** @param {Map<string,number>} map @param {string} key @param {number} delta */
  function bump(map, key, delta) {
    const next = (map.get(key) || 0) + delta;
    if (next > 0) map.set(key, next);
    else map.delete(key);
  }

  return {
    /** @param {Entry} entry @param {string} scope */
    async resolve(entry, scope) {
      const epoch = generation;
      const hash = createHash('sha256').update(JSON.stringify([scope, entry.relayKey])).digest('hex').slice(0, 24);
      const provider = `wisle-relay-${hash}`;
      const model = entry.modelId;
      const port = await (listening ??= listen());
      if (generation !== epoch) throw createCloudError('MODEL_SOURCE_OFFLINE', '来源设备当前离线');
      const path = `/${provider}/v1`;
      const profile = {
        apiKeyEnv, api: 'openai-completions', displayName: entry.label, baseURL: `http://127.0.0.1:${port}${path}`,
        models: [{ id: model, name: entry.label, contextWindow: 32768, maxTokens: 4096 }],
      };
      bump(liveProviders, provider, 1);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        handles.delete(release);
        bump(liveProviders, provider, -1);
        if (!liveProviders.has(provider)) {
          routes.delete(`${path}/chat/completions`);
          void removeProvider(options, provider).catch(() => { /* next startup reconciliation also removes stale routes */ });
        }
      };
      handles.add(release);
      try {
        await upsertProvider(options, provider, profile);
      } catch (err) {
        release();
        throw err;
      }
      if (generation !== epoch) {
        release();
        throw createCloudError('MODEL_SOURCE_OFFLINE', '来源设备当前离线');
      }
      routes.set(`${path}/chat/completions`, entry);
      return { provider, model };
    },
    clear() {
      generation++;
      routes.clear();
      for (const release of [...handles]) release();
    },
    dispose() {
      this.clear();
      server?.close();
      server?.closeAllConnections();
      server = undefined;
      listening = undefined;
    },
  };
}

module.exports = { attachRelayCredential, createHarnessBridge };
