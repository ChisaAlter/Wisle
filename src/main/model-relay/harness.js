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
 * @param {Daemon} options
 * @param {Array<{op:string,path:string[],value?:any}>} ops
 */
async function mutateProviders(options, ops) {
  const { assertLoopbackBaseUrl, callLocalHarnessRpc } = require('../cloud-v2/device-tunnel/device-rpc-handler');
  const baseUrl = assertLoopbackBaseUrl(options.getDaemonBaseUrl?.());
  const cookie = options.getDaemonCookie?.() || '';
  const settings = await callLocalHarnessRpc({ baseUrl, cookie, method: 'settings/describe', args: {} });
  const namespaces = Array.isArray(settings.namespaces) ? settings.namespaces : [];
  const ns = 'llm-pi-ai';
  const expectedRevision = namespaces.find(row => row.ns === ns)?.revision;
  if (!Number.isInteger(expectedRevision)) throw createCloudError('MODEL_UNAVAILABLE', '暂时无法使用此模型');
  await callLocalHarnessRpc({ baseUrl, cookie, method: 'settings/mutate', args: { ns, expectedRevision, ops } });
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
  const installed = new Set();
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

  return {
    /** @param {Entry} entry @param {string} scope */
    async resolve(entry, scope) {
      const epoch = generation;
      const hash = createHash('sha256').update(JSON.stringify([scope, entry.relayKey])).digest('hex').slice(0, 24);
      const provider = `wisle-relay-${hash}`;
      const model = entry.modelId;
      const port = await (listening ??= listen());
      const path = `/${provider}/v1`;
      const profile = {
        apiKeyEnv, api: 'openai-completions', displayName: entry.label, baseURL: `http://127.0.0.1:${port}${path}`,
        models: [{ id: model, name: entry.label, contextWindow: 32768, maxTokens: 4096 }],
      };
      if (generation !== epoch) throw createCloudError('MODEL_SOURCE_OFFLINE', '来源设备当前离线');
      await mutateProviders(options, [{ op: 'set', path: ['providers', provider], value: profile }]);
      if (generation !== epoch) throw createCloudError('MODEL_SOURCE_OFFLINE', '来源设备当前离线');
      routes.set(`${path}/chat/completions`, entry);
      installed.add(provider);
      return { provider, model };
    },
    clear() {
      generation++;
      routes.clear();
      const stale = [...installed];
      installed.clear();
      if (stale.length && options.getDaemonBaseUrl?.()) {
        void mutateProviders(options, stale.map(provider => ({ op: 'unset', path: ['providers', provider] }))).catch(() => { /* best-effort volatile route cleanup after disconnect */ });
      }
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
