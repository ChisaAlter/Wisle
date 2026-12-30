'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {
  FetchSseError,
  createSseParser,
  parseSseChunk,
  streamFetchSse,
  openFetchSse,
  HydrationError,
  awaitHydrated,
  EnvClientError,
  createEnvironmentRegistry,
} = require('./index');
const { createInbox, createStreamMux } = require('./stream-mux');
const { createDesktopRelay, extractSafeUploadHeaders } = require('./desktop-relay');
const { requestAddress } = require('./gateway-request');

/**
 * Create a mock `Response` whose body streams arbitrary UTF-8 string chunks.
 * @param {string[]} chunks
 * @param {{ status?: number, statusText?: string, contentType?: string }} [opts]
 */
function makeStreamingSseResponse(chunks, opts = {}) {
  const encoder = new TextEncoder();
  let idx = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx]));
        idx += 1;
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, {
    status: opts.status ?? 200,
    statusText: opts.statusText ?? 'OK',
    headers: { 'content-type': opts.contentType ?? 'text/event-stream; charset=utf-8' },
  });
}

test('src/shared/env-client modules have zero zod and zero Node-only builtin imports', () => {
  const dir = __dirname;
  const prodFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'));
  assert.ok(prodFiles.length >= 4);
  for (const file of prodFiles) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.equal(/require\(\s*['"](?:node:)?(?:fs|net|http|https|crypto|child_process|os|path|zod)['"]\s*\)/.test(src), false, `${file} must stay browser/Node pure`);
  }
});

test('fetch-sse parser handles CRLF/LF/CR split across chunks, multi-line data, BOM, comments, and Last-Event-ID', async () => {
  const parser = createSseParser();
  const out = [
    ...parser.feed('\uFEFF: heartbeat comment\r\nid: 101\r'),
    ...parser.feed('\nevent: bot.update\r\ndata: line 1\rdata: line 2\r\nretry: 1500\r\n\r\n'),
    ...parser.feed('id: ignored\0nul\ndata: second\n\n'),
  ];
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], {
    event: 'bot.update',
    data: 'line 1\nline 2',
    id: '101',
    retry: 1500,
  });
  assert.deepEqual(out[1], {
    event: 'message',
    data: 'second',
    id: '101',
    retry: null,
  });
  assert.equal(parseSseChunk('data: single\n\n')[0].data, 'single');

  // Authenticated fetch headers + Last-Event-ID + abort
  /** @type {Array<{ url: string, headers: Record<string, string> }>} */
  const calls = [];
  const ac = new AbortController();
  /** @type {import('./fetch-sse').SseEventMessage[]} */
  const events = [];

  const handle = openFetchSse({
    url: 'http://127.0.0.1:4555/env/tgt1/dsh-bots/events',
    gatewayToken: 'gw_secret_token_abc',
    lastEventId: 'evt-99',
    signal: ac.signal,
    fetchImpl: /** @type {typeof fetch} */ (async (url, init) => {
      calls.push({ url: String(url), headers: /** @type {Record<string, string>} */ (init?.headers || {}) });
      return makeStreamingSseResponse([
        'id: evt-100\ndata: first\r\n\r\n',
        'id: evt-101\ndata: second\r\n\r\n',
      ]);
    }),
    onEvent: (ev) => {
      events.push(ev);
      if (events.length === 1) ac.abort();
    },
  });
  await handle.done;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers['X-Wisle-Gateway-Token'], 'gw_secret_token_abc');
  assert.equal(calls[0].headers['Last-Event-ID'], 'evt-99');
  assert.equal(events.length, 1);
  assert.equal(handle.getLastEventId(), 'evt-100');

  // Rejects query-string token defensively
  await assert.rejects(
    async () => {
      for await (const _ev of streamFetchSse({
        url: 'http://127.0.0.1:4555/env/tgt1/dsh-bots/events?token=leak',
        fetchImpl: /** @type {typeof fetch} */ (async () => makeStreamingSseResponse([])),
      })) {
        assert.fail('should not yield events');
      }
    },
    (err) => err instanceof FetchSseError && err.code === 'SSE_TOKEN_IN_QUERY_FORBIDDEN',
  );

  // Propagates HTTP 401 and invalid Content-Type errors cleanly
  await assert.rejects(
    async () => {
      for await (const _ev of streamFetchSse({
        url: 'http://127.0.0.1:4555/env/tgt1/dsh-bots/events',
        fetchImpl: /** @type {typeof fetch} */ (async () => new Response('unauthorized', { status: 401, statusText: 'Unauthorized' })),
      })) {
        assert.fail('should not yield events');
      }
    },
    (err) => err instanceof FetchSseError && err.code === 'SSE_HTTP_ERROR' && err.status === 401,
  );

  await assert.rejects(
    async () => {
      for await (const _ev of streamFetchSse({
        url: 'http://127.0.0.1:4555/env/tgt1/dsh-bots/events',
        fetchImpl: /** @type {typeof fetch} */ (async () => new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })),
      })) {
        assert.fail('should not yield events');
      }
    },
    (err) => err instanceof FetchSseError && err.code === 'SSE_INVALID_CONTENT_TYPE',
  );
});

test('awaitHydrated catches P0-2 openState=error trap, openError, cursor lag, binding mismatch, and unresolvable model', async () => {
  const validCatalog = {
    status: 'ready',
    models: [{ id: 'cloud-model-1' }, { id: 'cloud-model-default' }],
    defaultModelId: 'cloud-model-default',
  };

  /** @param {Record<string, unknown>} overrides */
  function makeRef(overrides = {}) {
    const snap = {
      openState: 'open',
      openError: null,
      modelSelection: { modelId: 'cloud-model-1' },
      ...(/** @type {Record<string, unknown>} */ (overrides.snap || {})),
    };
    const binding = {
      session: { getSnapshot: () => snap },
      boundTargetKey: 'tgt_cloud_1',
      boundClientSessionKey: 'csk_1',
      opId: 'op_1',
      eventSource: { appliedSeq: 42 },
      ...overrides,
    };
    return { ready: Promise.resolve(binding) };
  }

  // 1. P0-2 trap: ref.ready resolves normally, but openState === 'error' -> MUST reject!
  await assert.rejects(
    () => awaitHydrated(makeRef({ snap: { openState: 'error', openError: { code: 'RemoteFailure' } } }), {
      targetKey: 'tgt_cloud_1',
      clientSessionKey: 'csk_1',
      opId: 'op_1',
      targetThroughSeq: 40,
      resolveTargetCatalog: () => validCatalog,
    }),
    (err) => err instanceof HydrationError && err.code === 'HYDRATION_SESSION_OPEN_FAILED',
  );

  // 2. openState === 'open' with non-null openError -> MUST reject!
  await assert.rejects(
    () => awaitHydrated(makeRef({ snap: { openState: 'open', openError: new Error('stale err') } }), {
      targetKey: 'tgt_cloud_1',
      clientSessionKey: 'csk_1',
      opId: 'op_1',
      targetThroughSeq: 40,
      resolveTargetCatalog: () => validCatalog,
    }),
    (err) => err instanceof HydrationError && err.code === 'HYDRATION_SESSION_OPEN_FAILED',
  );

  // 3. appliedSeq < targetThroughSeq -> MUST reject!
  await assert.rejects(
    () => awaitHydrated(makeRef({ eventSource: { appliedSeq: 19 } }), {
      targetKey: 'tgt_cloud_1',
      clientSessionKey: 'csk_1',
      opId: 'op_1',
      targetThroughSeq: 20,
      resolveTargetCatalog: () => validCatalog,
    }),
    (err) => err instanceof HydrationError && err.code === 'HYDRATION_HISTORY_INCOMPLETE',
  );

  // 4. boundTargetKey mismatch -> MUST reject!
  await assert.rejects(
    () => awaitHydrated(makeRef({ boundTargetKey: 'tgt_local' }), {
      targetKey: 'tgt_cloud_1',
      clientSessionKey: 'csk_1',
      opId: 'op_1',
      targetThroughSeq: 40,
      resolveTargetCatalog: () => validCatalog,
    }),
    (err) => err instanceof HydrationError && err.code === 'HYDRATION_TARGET_MISMATCH',
  );

  // 5. boundClientSessionKey mismatch (nativeSessionId collision guard) -> MUST reject!
  await assert.rejects(
    () => awaitHydrated(makeRef({ boundClientSessionKey: 'csk_other' }), {
      targetKey: 'tgt_cloud_1',
      clientSessionKey: 'csk_1',
      opId: 'op_1',
      targetThroughSeq: 40,
      resolveTargetCatalog: () => validCatalog,
    }),
    (err) => err instanceof HydrationError && err.code === 'HYDRATION_SESSION_KEY_MISMATCH',
  );

  // 6. Missing / `{ lastUsed: null, next: null }` or unresolvable model with NO default -> MUST reject!
  await assert.rejects(
    () => awaitHydrated(makeRef({ snap: { modelSelection: { lastUsed: null, next: null } } }), {
      targetKey: 'tgt_cloud_1',
      clientSessionKey: 'csk_1',
      opId: 'op_1',
      targetThroughSeq: 40,
      resolveTargetCatalog: () => ({ status: 'ready', models: [{ id: 'cloud-model-1' }], defaultModelId: null }),
    }),
    (err) => err instanceof HydrationError && err.code === 'HYDRATION_MODEL_UNRESOLVABLE',
  );

  // 7. Unresolvable model + invalid defaultModelId (default not in catalog) -> MUST reject!
  await assert.rejects(
    () => awaitHydrated(makeRef({ snap: { modelSelection: { modelId: 'local-only-model' } } }), {
      targetKey: 'tgt_cloud_1',
      clientSessionKey: 'csk_1',
      opId: 'op_1',
      targetThroughSeq: 40,
      resolveTargetCatalog: () => ({ status: 'ready', models: [{ id: 'cloud-model-1' }], defaultModelId: 'ghost-model' }),
    }),
    (err) => err instanceof HydrationError && err.code === 'HYDRATION_MODEL_UNRESOLVABLE',
  );

  // 8. Catalog not ready -> MUST reject even if defaultModelId is declared!
  await assert.rejects(
    () => awaitHydrated(makeRef({ snap: { modelSelection: { modelId: 'cloud-model-1' } } }), {
      targetKey: 'tgt_cloud_1',
      clientSessionKey: 'csk_1',
      opId: 'op_1',
      targetThroughSeq: 40,
      resolveTargetCatalog: () => ({ status: 'loading', models: [{ id: 'cloud-model-1' }], defaultModelId: 'cloud-model-1' }),
    }),
    (err) => err instanceof HydrationError && err.code === 'HYDRATION_CATALOG_NOT_READY',
  );

  // 9. Missing/unresolvable model falls back to target default ONLY when catalog is ready & default is in catalog
  const fallbackOk = await awaitHydrated(makeRef({ snap: { modelSelection: { modelId: 'local-only-model' } } }), {
    targetKey: 'tgt_cloud_1',
    clientSessionKey: 'csk_1',
    opId: 'op_1',
    targetThroughSeq: 40,
    resolveTargetCatalog: () => validCatalog,
  });
  assert.equal(fallbackOk.hydrated, true);
  assert.equal(fallbackOk.resolvedModelId, 'cloud-model-default');

  // 10. Real Harness ModelSelectionProjection shape { next: { provider, model } } resolves directly without default fallback
  const harnessProjOk = await awaitHydrated(
    makeRef({ snap: { modelSelection: { next: { provider: 'deepseek-account', model: 'cloud-model-1' } } } }),
    {
      targetKey: 'tgt_cloud_1',
      clientSessionKey: 'csk_1',
      opId: 'op_1',
      targetThroughSeq: 40,
      resolveTargetCatalog: () => validCatalog,
    },
  );
  assert.equal(harnessProjOk.hydrated, true);
  assert.equal(harnessProjOk.resolvedModelId, 'cloud-model-1');
  assert.equal(harnessProjOk.usedDefaultFallback, false);
  assert.equal(fallbackOk.usedDefaultFallback, true);

  // 10. All invariants satisfied -> resolves cleanly without fallback
  const ok = await awaitHydrated(makeRef(), {
    targetKey: 'tgt_cloud_1',
    clientSessionKey: 'csk_1',
    opId: 'op_1',
    targetThroughSeq: 42,
    resolveTargetCatalog: () => validCatalog,
  });
  assert.deepEqual(ok, {
    hydrated: true,
    opId: 'op_1',
    targetKey: 'tgt_cloud_1',
    clientSessionKey: 'csk_1',
    appliedSeq: 42,
    resolvedModelId: 'cloud-model-1',
    usedDefaultFallback: false,
  });
});

test('EnvironmentRegistry enforces per-targetKey models/catalog isolation, zero projection stripping, and Harness/bots dispatch', async () => {
  /** @type {Array<{ url: string, headers: Headers, body: unknown }>} */
  const fetchCalls = [];
  /** @type {Array<{ url: string, protocols: string[] }>} */
  const wsCalls = [];

  const registry = createEnvironmentRegistry({
    fetchImpl: /** @type {typeof fetch} */ (async (url, init) => {
      const headers = new Headers(init?.headers);
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      let parsedBody = rawBody || null;
      if (rawBody) {
        try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = rawBody; }
      }
      fetchCalls.push({ url: String(url), headers, body: parsedBody });

      const respond = (value) => {
        assert.equal(parsedBody.type, 'client-request');
        assert.equal(typeof parsedBody.rpcId, 'string');
        assert.ok(String(url).endsWith('/api/' + parsedBody.method));
        return Response.json({ type: 'server-response', rpcId: parsedBody.rpcId, result: { ok: true, value } });
      };
      if (String(url).includes('/env/tgt_cloud/api/models/catalog')) {
        return respond({ models: [{ id: 'cloud-deepseek-v3' }], defaultModelId: 'cloud-deepseek-v3' });
      }
      if (String(url).includes('/env/tgt_local/api/models/catalog')) {
        return respond({ models: [{ id: 'local-ollama' }], defaultModelId: 'local-ollama' });
      }
      if (String(url).includes('/api/session/list')) {
        return respond({
          sessions: [{
            id: 's_bot_1',
            owner: 'dsh-whale:yuyu',
            title: 'Yuyu Bot',
            modelSelection: { modelId: 'cloud-deepseek-v3' },
            inbox: [{ id: 'm1', unread: true }],
            projections: { botId: 'yuyu' },
          }],
        });
      }
      if (String(url).includes('/dsh-bots/rpc')) {
        return new Response(JSON.stringify({ ok: true, bots: [{ id: 'yuyu' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ uploaded: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
    createWebSocket: (url, protocols) => {
      wsCalls.push({ url, protocols });
      return { url, protocols };
    },
  });

  const baseRef = {
    connectionId: 'conn_1',
    providerId: 'wisle-cloud',
    endpointId: 'cloud-sandbox:spc_1',
    nodeId: 'cloud:abc:spc_1',
    spaceId: 'spc_1',
    partition: { origin: 'https://cloud.wisle.ai', userId: 'u1', tenantId: 't1' },
    trustTier: 'T1_MANAGED_CLOUD',
    computeBilling: 'metered-official',
    modelBilling: 'metered-official',
    displayName: 'Wisle Cloud',
  };

  registry.register({
    targetKey: 'tgt_local',
    targetRef: { ...baseRef, kind: 'local', providerId: 'local', endpointId: 'local', displayName: 'Local' },
    gatewayOrigin: 'http://127.0.0.1:4999',
    gatewayToken: 'gw_tok_1',
    capabilities: { protocolVersion: 2, sessionReadMode: 'readOpen', stagedRead: true },
    generationId: 1,
  });
  const cloudClient = registry.register({
    targetKey: 'tgt_cloud',
    targetRef: { ...baseRef, kind: 'primary-cloud' },
    gatewayOrigin: 'http://127.0.0.1:4999',
    gatewayToken: 'gw_tok_1',
    capabilities: { protocolVersion: 1, sessionReadMode: 'legacyFollow', stagedRead: false, bots: true },
    generationId: 2,
  });

  // Bind cloud session and verify models/catalog routes STRICTLY to tgt_cloud (NEVER tgt_local!)
  registry.bindSession('csk_yuyu_cloud', 'tgt_cloud');
  const cloudCatalog = /** @type {{ defaultModelId: string }} */ (await registry.fetchModelCatalogForSession('csk_yuyu_cloud'));
  assert.equal(cloudCatalog.defaultModelId, 'cloud-deepseek-v3');
  assert.equal(fetchCalls[0].url, 'http://127.0.0.1:4999/env/tgt_cloud/api/models/catalog');
  assert.equal(fetchCalls[0].headers.get('X-Wisle-Gateway-Token'), 'gw_tok_1');

  // Unbound session fails closed instead of falling back to local Host
  await assert.rejects(
    () => registry.fetchModelCatalogForSession('csk_unknown'),
    (err) => err instanceof EnvClientError && err.code === 'ENV_CLIENT_UNBOUND_SESSION',
  );

  // Harness __DSH_TRANSPORT__ adapter routes models/catalog & session/list by active/session targetKey
  // and preserves full managed/teammate projections (`modelSelection`, `inbox`, `title`)
  let activeTargetKey = 'tgt_cloud';
  const { transport, fileUpload } = registry.createHarnessTransportAdapter({
    getActiveTargetKey: () => activeTargetKey,
  });

  const request = { args: { clientSessionKey: 'csk_yuyu_cloud', includeManagedOwners: true } };
  const reply = await transport.rpc.call('/api', 'session/list', request);
  assert.equal(reply.ok, true);
  assert.deepEqual(fetchCalls[1].body.payload, request);
  const sessionList = reply.value;
  // Response retains modelSelection, inbox, title, and projections intact
  assert.deepEqual(sessionList.sessions[0].modelSelection, { modelId: 'cloud-deepseek-v3' });
  assert.deepEqual(sessionList.sessions[0].inbox, [{ id: 'm1', unread: true }]);
  assert.equal(sessionList.sessions[0].title, 'Yuyu Bot');
  assert.deepEqual(sessionList.sessions[0].projections, { botId: 'yuyu' });

  // Harness WebSocket uses subprotocol auth (never query token)
  transport.createWebSocket('/api/remote.mux');
  assert.equal(wsCalls.length, 1);
  assert.equal(wsCalls[0].url, 'ws://127.0.0.1:4999/env/tgt_cloud/api/remote.mux');
  assert.deepEqual(wsCalls[0].protocols, ['wisle.v2', 'wisle-auth.gw_tok_1']);

  // Harness fileUpload injects X-Wisle-Gateway-Token and routes to active target
  const uploadHeaders = new Headers({ 'Content-Type': 'text/plain', 'x-wisle-gateway-token': 'stale' });
  const uploadRes = await fileUpload.fetch('/api/files/upload', {
    method: 'POST', body: 'abc', headers: uploadHeaders,
  });
  assert.equal(uploadRes.status, 200);
  assert.equal(fetchCalls[2].url, 'http://127.0.0.1:4999/env/tgt_cloud/api/files/upload');
  assert.equal(fetchCalls[2].headers.get('X-Wisle-Gateway-Token'), 'gw_tok_1');

  assert.equal(fetchCalls[2].headers.get('content-type'), 'text/plain');
  assert.equal(uploadHeaders.get('X-Wisle-Gateway-Token'), 'stale');

  // Same-origin same-targetKey absolute URL is permitted
  const absSameRes = await fileUpload.fetch('http://127.0.0.1:4999/env/tgt_cloud/api/files/upload', { method: 'POST', body: 'ok' });
  assert.equal(absSameRes.status, 200);

  // SECURITY: fileUpload.fetch MUST block external URLs, cross-target URLs, traversal, and query tokens (never leaks X-Wisle-Gateway-Token!)
  const callsBeforeAttack = fetchCalls.length;
  for (const badUrl of [
    'https://evil.example/steal',
    'http://127.0.0.1:4999/env/tgt_local/api/files/upload',
    '/api/../../env/tgt_local/api/files/upload',
    '/api/files/upload?token=leak',
    '//evil.example/steal',
  ]) {
    await assert.rejects(
      () => fileUpload.fetch(badUrl, { method: 'POST', body: 'x' }),
      (err) => err instanceof EnvClientError && err.code === 'ENV_CLIENT_FORBIDDEN_URL',
    );
  }
  assert.equal(fetchCalls.length, callsBeforeAttack, 'blocked upload URLs must never invoke fetch');

  // SECURITY: createWebSocket MUST block cross-origin and cross-target absolute ws:// URLs
  for (const badWsUrl of [
    'ws://evil.example/steal',
    'ws://127.0.0.1:4999/env/tgt_local/api/remote.mux',
  ]) {
    assert.throws(
      () => transport.createWebSocket(badWsUrl),
      (err) => err instanceof EnvClientError && err.code === 'ENV_CLIENT_FORBIDDEN_URL',
    );
  }

  // Teammate botsRpc routes cleanly through the same EnvironmentClient
  const botsRes = /** @type {{ ok: boolean, bots: Array<{ id: string }> }} */ (
    await cloudClient.botsRpc('bots.list', { includeManaged: true })
  );
  assert.equal(botsRes.ok, true);
  assert.equal(botsRes.bots[0].id, 'yuyu');
  assert.equal(fetchCalls[fetchCalls.length - 1].url, 'http://127.0.0.1:4999/env/tgt_cloud/dsh-bots/rpc');

  await transport.rpc.call('/api', 'session/list', { args: {} });
  assert.deepEqual(fetchCalls.at(-1).body.payload, { args: {} }, 'leave owner filters to the caller');

  // Stale generation unregister does not evict newer client
  assert.equal(registry.unregister('tgt_cloud', 1), false);
  assert.ok(registry.get('tgt_cloud'));
  assert.equal(registry.unregister('tgt_cloud', 2), true);
  assert.equal(registry.get('tgt_cloud'), null);

  activeTargetKey = 'tgt_local';
  assert.equal(transport.streamBaseUrl, 'http://127.0.0.1:4999/env/tgt_local');
});

test('RPC accepts only matching replies and preserves a legitimate host failure', async () => {
  const replies = [
    { rpcId: 'unrelated' },
    { type: 'client-request' },
    { result: { ok: 'true' } },
    { result: { ok: false, error: { code: 'NOT_FOUND' } } },
  ];
  const registry = createEnvironmentRegistry({
    fetchImpl: async (_url, init) => {
      const { rpcId } = JSON.parse(String(init?.body));
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: [] }, ...replies.shift() });
    },
  });
  const client = registry.register({
    targetKey: 'cloud', generationId: 1, targetRef: { kind: 'primary-cloud' },
    gatewayOrigin: 'http://127.0.0.1:4999', gatewayToken: 'test',
  });
  const list = () => client.rpc.call('/api', 'session/list');
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(list, { code: 'INVALID_RPC_RESPONSE' });
  }
  assert.deepEqual(await list(), { ok: false, error: { code: 'NOT_FOUND' } });
  registry.unregister('cloud', 1);
});

test('two cloud accounts may reuse a native bot session without sharing ownership or changing payload content', async () => {
  const sessionKey = (key, id) => key + '-' + id;
  const registry = createEnvironmentRegistry({ sessionKey });
  const sent = [];
  const create = (targetKey) => registry.register({
    targetKey, targetRef: { kind: 'other-cloud', targetKey },
    gatewayOrigin: 'http://127.0.0.1:8081', gatewayToken: 'fixture',
    relay: {
      async botsRpc(method, params) {
        sent.push([targetKey, method, params]);
        return { ok: true, result: {
          bots: [{ id: 'bot', chatSessionId: 'shared', homeSessionId: 'shared', prompt: { sessionId: 'private' } }],
          chatsByBot: { bot: { chats: [
            { id: 'shared', sessionId: 'shared', chatId: 'shared' },
            { chatId: 'logical', sessionId: 'child', parentSessionId: 'shared' },
          ] } },
        } };
      },
    },
  });
  const a = create('a'), b = create('b');
  const first = (await a.botsRpc('bots.list')).result;
  const second = (await b.botsRpc('bots.list')).result;
  assert.equal(first.bots[0].chatSessionId, 'a-shared');
  assert.equal(second.bots[0].homeSessionId, 'b-shared');
  assert.equal(first.bots[0].prompt.sessionId, 'private');
  assert.equal(registry.resolveSessionTarget('private'), null);
  assert.deepEqual(first.chatsByBot.bot.chats, [
    { id: 'a-shared', sessionId: 'a-shared', chatId: 'a-shared' },
    { chatId: 'logical', sessionId: 'a-child', parentSessionId: 'a-shared' },
  ]);
  await a.botsRpc('bots.chats.seen', { botId: 'bot', sessionId: 'a-shared', chatId: 'logical', content: { sessionId: 'a-child' } });
  assert.deepEqual(sent[2], ['a', 'bots.chats.seen', {
    botId: 'bot', sessionId: 'shared', chatId: 'logical', content: { sessionId: 'a-child' },
  }]);
  await assert.rejects(b.botsRpc('bots.chats.seen', { sessionId: 'a-shared' }), { code: 'SESSION_TARGET_CONFLICT' });
  assert.equal(sent.length, 3);
  assert.throws(() => registry.bindSession('a-shared', 'a', 'wrong-id'), { code: 'SESSION_TARGET_CONFLICT' });
  assert.equal(registry.nativeSessionId('a-shared'), 'shared');
});

test('awaitHydrated allows default fallback on cloud-to-local return when cloud model is absent from local catalog', async () => {
  const mkBinding = (catalog) => ({
    ready: Promise.resolve({
      targetKey: 'local',
      clientSessionKey: 'csk-return',
      appliedSeq: 4,
      session: {
        getSnapshot: () => ({
          openState: 'open',
          modelSelection: { provider: 'wisle-cloud', model: 'cloud-only-model' },
        }),
      },
      modelCatalogDirectory: {
        getSnapshot: () => catalog,
      },
      modelDirectory: {
        getResolvedModelId: () => 'local-provider/local-default',
      },
    }),
  });

  const localCatalog = {
    status: 'ready',
    defaultModelId: 'local-provider/local-default',
    value: {
      groups: [{ id: 'local-provider', models: [{ id: 'local-default' }] }],
    },
  };

  // With allowDefaultFallback: true, absent cloud model silently resolves to local default/picker
  const ok = await awaitHydrated(mkBinding(localCatalog), {
    targetKey: 'local',
    clientSessionKey: 'csk-return',
    targetThroughSeq: 4,
    model: { provider: 'wisle-cloud', model: 'cloud-only-model' },
    allowDefaultFallback: true,
  });
  assert.equal(ok.resolvedModelId, 'local-provider/local-default');
  assert.equal(ok.usedDefaultFallback, true);

  // With allowDefaultFallback: false (strict), absent cloud model still fails closed
  await assert.rejects(
    () => awaitHydrated(mkBinding(localCatalog), {
      targetKey: 'local',
      clientSessionKey: 'csk-return',
      targetThroughSeq: 4,
      model: { provider: 'wisle-cloud', model: 'cloud-only-model' },
      allowDefaultFallback: false,
    }),
    (err) => err instanceof HydrationError && err.code === 'HYDRATION_MODEL_MISMATCH',
  );
});

test('EnvironmentRegistry retains known identity and session bindings across updateTargetRef, suspend, markReconnecting, and wipes only on explicit unregister', async () => {
  const registry = createEnvironmentRegistry({
    sessionKey: (targetKey, nativeId) => `${targetKey}:${nativeId}`,
  });
  let notifications = 0;
  const unsub = registry.subscribe(() => { notifications += 1; });

  const cloudKey = 'a'.repeat(64);
  const siblingKey = 'b'.repeat(64);
  const baseRef = {
    connectionId: 'conn-1',
    kind: 'primary-cloud',
    providerId: 'wisle-cloud',
    endpointId: 'cloud-sandbox:sp-1',
    nodeId: 'cloud:hash:sp-1',
    spaceId: 'sp-1',
    partition: { origin: 'https://wisle.net', userId: 'u1', tenantId: 't1' },
    trustTier: 'T1_MANAGED_CLOUD',
    computeBilling: 'metered-official',
    modelBilling: 'metered-official',
    displayName: 'Wisle 云端',
  };

  let resetCalls = 0;
  const client = registry.register({
    targetKey: cloudKey,
    targetRef: baseRef,
    generationId: 2,
    gatewayOrigin: 'http://127.0.0.1:4999',
    gatewayToken: 'gw_tok_1',
    state: 'Connected',
    authState: 'authenticated',
    runtimeState: 'active',
    linkState: 'online',
    accessGates: { known: true, canControl: true, canDispatch: true },
    onResetStreams: () => { resetCalls += 1; },
    relay: {
      rpc: { call: async () => ({ ok: true, value: {} }), open: async function* () {}, resetStreams: () => {} },
      fileUpload: { fetch: async () => new Response('ok') },
      botsRpc: async () => ({ ok: true, result: { bots: [{ id: 'bot-1', chatSessionId: 'sess-native-1' }] } }),
      botsEvents: () => ({ close() {} }),
      streamBotsEvents: async function* () {},
    },
  });
  registry.register({
    targetKey: siblingKey,
    targetRef: { ...baseRef, connectionId: 'conn-2', spaceId: 'sp-2', endpointId: 'cloud-sandbox:sp-2' },
    generationId: 1,
    gatewayOrigin: 'http://127.0.0.1:4999',
    gatewayToken: 'gw_tok_2',
    state: 'Connected',
    authState: 'authenticated',
    runtimeState: 'active',
    linkState: 'online',
    accessGates: { known: true, canControl: true, canDispatch: true },
  });

  // Bind both a direct session and a bot session on cloudKey, plus one on siblingKey
  registry.bindSession('csk-cloud-direct', cloudKey, 'native-direct');
  await client.botsRpc('bots.list');
  const mappedBotSession = `${cloudKey}:sess-native-1`;
  assert.equal(registry.resolveSessionTarget(mappedBotSession), cloudKey);
  assert.equal(registry.nativeSessionId(mappedBotSession), 'sess-native-1');
  registry.bindSession('csk-sibling', siblingKey, 'native-sibling');

  // 1. updateTargetRef updates targetRef & 3-axis state in-place without disposing or wiping bindings
  const notesBeforePatch = notifications;
  assert.equal(registry.updateTargetRef(cloudKey, {
    targetRef: { displayName: 'Wisle 主云端' },
    runtimeState: 'warming',
    accessGates: { known: true, canControl: true, canDispatch: false },
  }), true);
  assert.equal(notifications, notesBeforePatch + 1);
  assert.equal(client.targetRef.displayName, 'Wisle 主云端');
  assert.equal(client.authState, 'authenticated');
  assert.equal(client.runtimeState, 'warming');
  assert.equal(client.linkState, 'online');
  assert.deepEqual(client.accessGates, { known: true, canControl: true, canDispatch: false });
  assert.equal(registry.getKnown(cloudKey)?.runtimeState, 'warming');
  assert.equal(registry.resolveSessionTarget('csk-cloud-direct'), cloudKey);
  assert.equal(registry.resolveSessionTarget(mappedBotSession), cloudKey);
  assert.equal(registry.nativeSessionId(mappedBotSession), 'sess-native-1');
  assert.equal(resetCalls, 0);

  // Repeating identical updateTargetRef is a no-op notification
  const notesAfterPatch = notifications;
  registry.updateTargetRef(cloudKey, {
    targetRef: { displayName: 'Wisle 主云端' },
    runtimeState: 'warming',
    accessGates: { known: true, canControl: true, canDispatch: false },
  });
  assert.equal(notifications, notesAfterPatch);

  // 2. suspend (sleeping) resets streams without removing known identity or session/bot bindings
  assert.equal(registry.suspend(cloudKey, {
    generationId: 2,
    runtimeState: 'sleeping',
    linkState: 'online',
    accessGates: { known: true, canControl: true, canDispatch: false },
  }), true);
  assert.equal(resetCalls, 1);
  assert.equal(client.state, 'Sleeping');
  assert.equal(client.runtimeState, 'sleeping');
  assert.equal(registry.hasKnown(cloudKey), true);
  assert.equal(registry.getKnown(cloudKey)?.runtimeState, 'sleeping');
  assert.equal(registry.resolveSessionTarget('csk-cloud-direct'), cloudKey);
  assert.equal(registry.resolveSessionTarget(mappedBotSession), cloudKey);

  // Stale generation suspend/markReconnecting are ignored
  assert.equal(registry.suspend(cloudKey, 1), false);
  assert.equal(registry.markReconnecting(cloudKey, 1), false);

  // 3. markReconnecting resets streams without removing known identity or session/bot bindings
  assert.equal(registry.markReconnecting(cloudKey, {
    generationId: 2,
    accessGates: { known: true, canControl: true, canDispatch: false },
  }), true);
  assert.equal(resetCalls, 2);
  assert.equal(client.state, 'Reconnecting');
  assert.equal(client.linkState, 'reconnecting');
  assert.equal(registry.hasKnown(cloudKey), true);
  assert.equal(registry.getKnown(cloudKey)?.linkState, 'reconnecting');
  assert.equal(registry.resolveSessionTarget('csk-cloud-direct'), cloudKey);
  assert.equal(registry.resolveSessionTarget(mappedBotSession), cloudKey);

  // 4. Same-target refresh via register() with higher generation preserves bindings
  const refreshed = registry.register({
    targetKey: cloudKey,
    targetRef: { ...baseRef, displayName: 'Wisle 主云端' },
    generationId: 3,
    gatewayOrigin: 'http://127.0.0.1:4999',
    gatewayToken: 'gw_tok_1_v2',
    state: 'Connected',
    authState: 'authenticated',
    runtimeState: 'active',
    linkState: 'online',
    accessGates: { known: true, canControl: true, canDispatch: true },
  });
  assert.equal(refreshed.generationId, 3);
  assert.equal(registry.resolveSessionTarget('csk-cloud-direct'), cloudKey);
  assert.equal(registry.resolveSessionTarget(mappedBotSession), cloudKey);
  assert.equal(registry.nativeSessionId(mappedBotSession), 'sess-native-1');

  // 5. Explicit unregister(staleGen) is ignored; matching gen removes client, known, and ONLY that target's bindings
  assert.equal(registry.unregister(cloudKey, 2), false);
  assert.equal(registry.hasKnown(cloudKey), true);
  assert.equal(registry.unregister(cloudKey, 3), true);
  assert.equal(registry.get(cloudKey), null);
  assert.equal(registry.hasKnown(cloudKey), false);
  assert.equal(registry.resolveSessionTarget('csk-cloud-direct'), null);
  assert.equal(registry.resolveSessionTarget(mappedBotSession), null);
  assert.equal(registry.nativeSessionId(mappedBotSession), null);

  // Sibling same-origin target remains untouched
  assert.ok(registry.get(siblingKey));
  assert.equal(registry.hasKnown(siblingKey), true);
  assert.equal(registry.resolveSessionTarget('csk-sibling'), siblingKey);
  assert.ok(registry.listKnown().some((entry) => entry.targetKey === siblingKey));

  unsub();
});

class FakeMuxSocket extends EventTarget {
  constructor() {
    super();
    this.readyState = 0;
    /** @type {Array<Record<string, unknown>>} */
    this.sent = [];
    /** @type {{ code?: number, reason?: string } | null} */
    this.closedWith = null;
  }
  /** @param {string} data */
  send(data) { this.sent.push(JSON.parse(data)); }
  /** @param {number} [code] @param {string} [reason] */
  close(code, reason) {
    if (this.readyState >= 2) return;
    this.closedWith = { code, reason };
    this.readyState = 3;
  }
  emitOpen() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  /** @param {unknown} frame */
  emitMessage(frame) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  }
  emitError() {
    this.dispatchEvent(new Event('error'));
  }
  /** @param {number} code @param {string} reason */
  emitClose(code, reason) {
    this.readyState = 3;
    const ev = new Event('close');
    Object.assign(ev, { code, reason });
    this.dispatchEvent(ev);
  }
}

test('stream-mux closes idle WS on last stream exit, re-opens lazily, preserves close code/reason, and ignores unknown frames', async () => {
  /** @type {FakeMuxSocket[]} */
  const sockets = [];
  const mux = createStreamMux(() => {
    const s = new FakeMuxSocket();
    sockets.push(s);
    return /** @type {any} */ (s);
  });

  // 1. Two streams share one socket; unknown frame does NOT reset healthy streams.
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const it1 = mux.open('session/control', { args: {} }, ac1.signal)[Symbol.asyncIterator]();
  const it2 = mux.open('workspace/follow', { args: {} }, ac2.signal)[Symbol.asyncIterator]();
  const p1 = it1.next();
  const p2 = it2.next();
  assert.equal(sockets.length, 1);
  sockets[0].emitOpen();
  const [open1, open2] = sockets[0].sent;
  const id1 = String(open1.streamId);
  const id2 = String(open2.streamId);

  sockets[0].emitMessage({ streamId: id1, type: 'keepalive', extra: 1 });
  sockets[0].emitMessage(null);
  sockets[0].emitMessage({ streamId: id1, type: 'item', value: { seq: 1 } });
  sockets[0].emitMessage({ streamId: id2, type: 'item', value: { seq: 2 } });
  assert.deepEqual(await p1, { done: false, value: { seq: 1 } });
  assert.deepEqual(await p2, { done: false, value: { seq: 2 } });

  // Closing first stream leaves socket open while second is active.
  ac1.abort();
  await assert.rejects(() => it1.next());
  assert.equal(sockets[0].closedWith, null);

  // Server end on second stream exits last stream -> WS closes cleanly (1000, 'idle').
  const end2 = it2.next();
  sockets[0].emitMessage({ streamId: id2, type: 'end' });
  assert.deepEqual(await end2, { done: true, value: undefined });
  assert.deepEqual(sockets[0].closedWith, { code: 1000, reason: 'idle' });
  // Server-ended stream does not send redundant cancel frame.
  assert.equal(sockets[0].sent.some((f) => f.type === 'cancel' && f.streamId === id2), false);

  // 2. Next open() re-opens lazily; error before close preserves closeCode & closeReason.
  const ac3 = new AbortController();
  const it3 = mux.open('$events', { args: {} }, ac3.signal)[Symbol.asyncIterator]();
  const p3 = it3.next();
  assert.equal(sockets.length, 2);
  sockets[1].emitOpen();
  sockets[1].emitError();
  sockets[1].emitClose(4401, 'auth expired');
  await assert.rejects(
    () => p3,
    (err) => err && /** @type {any} */ (err).closeCode === 4401 && /** @type {any} */ (err).closeReason === 'auth expired',
  );

  // 3. Duplex uplink send() when socket is no longer OPEN surfaces STREAM_SOCKET_NOT_OPEN instead of dropping.
  const ac4 = new AbortController();
  /** @type {() => void} */
  let releaseUplink = () => {};
  const uplinkGate = new Promise((r) => { releaseUplink = () => r(undefined); });
  const uplink = (async function* () {
    await uplinkGate;
    yield { chunk: 'lost-check' };
  })();
  const it4 = mux.open('duplex/test', { args: {} }, ac4.signal, uplink)[Symbol.asyncIterator]();
  const p4 = it4.next();
  assert.equal(sockets.length, 3);
  sockets[2].emitOpen();
  sockets[2].readyState = 3; // Simulate abrupt drop before close event fires.
  releaseUplink();
  await assert.rejects(
    () => p4,
    (err) => err && /** @type {any} */ (err).code === 'STREAM_SOCKET_NOT_OPEN',
  );
});

test('createInbox handles bursts past legacy 1024 cap and enforces bounded STREAM_BACKPRESSURE', async () => {
  const inbox = createInbox();
  for (let i = 0; i < 2048; i += 1) inbox.push(i);
  inbox.close();
  const received = [];
  for await (const item of inbox) received.push(item);
  assert.equal(received.length, 2048);
  assert.equal(received[0], 0);
  assert.equal(received[2047], 2047);

  const tiny = createInbox({ maxSize: 3 });
  tiny.push('a');
  tiny.push('b');
  tiny.push('c');
  tiny.push('d');
  await assert.rejects(
    async () => {
      for await (const _item of tiny) { /* drain */ }
    },
    (err) => err && /** @type {any} */ (err).code === 'STREAM_BACKPRESSURE',
  );
});

test('desktop-relay races unsettled next() against abort, fires botsEvents.onOpen on start, and guards callback-only rejections', async () => {
  const targetKey = 'a'.repeat(64);
  /** @type {Array<Record<string, unknown>>} */
  const calls = [];
  /** @type {((v: unknown) => void) | null} */
  let resolveNext = null;
  let mode = 'hang-next';
  const relay = createDesktopRelay({
    dataRequest: async (msg) => {
      calls.push(msg);
      if (msg.action === 'cancel') return { ok: true, value: null };
      if (msg.action === 'open' || msg.action === 'events') {
        if (mode === 'fail-open') return { ok: false, code: 'UNAUTHORIZED', message: 'denied' };
        return { ok: true, value: null };
      }
      if (msg.action === 'next') {
        if (mode === 'fail-next') return { ok: false, code: 'STREAM_BROKEN', message: 'broken' };
        return new Promise((resolve) => { resolveNext = resolve; });
      }
      if (msg.action === 'upload') return { ok: true, value: { status: 200, body: '{"ok":true}' } };
      return { ok: true, value: {} };
    },
  }, { targetKey, generationId: 1 });

  // 1. Aborting while invoke('next') hangs settles immediately and sends cancel.
  const ac = new AbortController();
  const it = relay.rpc.open('/api', 'session/follow', { args: {} }, ac.signal)[Symbol.asyncIterator]();
  const pendingNext = it.next();
  await new Promise((r) => setImmediate(r));
  ac.abort(new Error('user cancelled'));
  await assert.rejects(() => pendingNext, /user cancelled/);
  assert.equal(calls.some((c) => c.action === 'cancel'), true);
  // Late settlement of abandoned next() does not throw.
  resolveNext?.({ ok: true, value: { done: false, value: 'late' } });

  // 2. botsEvents.onOpen fires on stream start BEFORE any SSE event arrives.
  calls.length = 0;
  let openedCount = 0;
  const sub = relay.botsEvents({
    onOpen: () => { openedCount += 1; },
    onEvent: () => { assert.fail('no event should arrive'); },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(openedCount, 1);
  sub.close();
  await sub.done;

  // 3. Callback-only consumer with onError does not leak unhandledRejection while awaiting done still rejects.
  mode = 'fail-next';
  /** @type {Error[]} */
  const errors = [];
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const failing = relay.botsEvents({
      onError: (err) => errors.push(err),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errors.length, 1);
    assert.equal(unhandled.length, 0, 'callback-only consumer must not emit unhandledRejection');
    await assert.rejects(() => failing.done, /broken/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // 4. upload forwards only data-relay's allowlisted safe headers and keeps .strict() compatibility.
  calls.length = 0;
  await relay.fileUpload.fetch('api/session/uploadFileBinary?sessionId=s1&name=a.txt', {
    method: 'POST',
    body: new Uint8Array([1, 2, 3]),
    headers: {
      'Content-Type': 'application/octet-stream',
      Accept: 'application/json',
      'X-File-Name': 'a.txt',
      'X-Upload-Id': 'up-1',
      'X-Content-Sha256': 'deadbeef',
      Authorization: 'Bearer secret',
      Cookie: 'sid=1',
      'X-Wisle-Gateway-Token': 'gw',
      'X-Wisle-Runtime-Wake': 'allow',
      'X-Unknown': 'drop',
      'Content-Disposition': 'attachment',
    },
  });
  const uploadMsg = calls.find((c) => c.action === 'upload');
  assert.deepEqual(Object.keys(uploadMsg).sort(), ['action', 'body', 'generationId', 'headers', 'path', 'requestId', 'targetKey']);
  assert.deepEqual(uploadMsg.headers, {
    'content-type': 'application/octet-stream',
    accept: 'application/json',
    'x-file-name': 'a.txt',
    'x-upload-id': 'up-1',
    'x-content-sha256': 'deadbeef',
  });
  assert.equal(extractSafeUploadHeaders({ 'X-File-Name': 'x'.repeat(513), Authorization: 'Bearer secret' }), undefined);

  calls.length = 0;
  await relay.fileUpload.fetch('api/session/uploadFileBinary?sessionId=s1&name=b.txt', {
    method: 'POST',
    body: new Uint8Array([4]),
  });
  assert.equal(Object.hasOwn(calls.find((c) => c.action === 'upload'), 'headers'), false);

  // 5. Optional intent forwards only when explicitly 'passive' | 'interactive'.
  calls.length = 0;
  await /** @type {any} */ (relay.rpc.call)('/api', 'session/list', { args: {} }, undefined, { intent: 'passive' });
  await /** @type {any} */ (relay.rpc.call)('/api', 'session/prompt', { args: {} }, undefined, { intent: 'interactive' });
  await /** @type {any} */ (relay.rpc.call)('/api', 'session/list', { args: {} });
  await relay.fileUpload.fetch('api/session/uploadFileBinary?sessionId=s1&name=c.txt', /** @type {any} */ ({
    method: 'POST',
    body: new Uint8Array([5]),
    intent: 'interactive',
  }));
  assert.equal(calls[0].intent, 'passive');
  assert.equal(calls[1].intent, 'interactive');
  assert.equal(Object.hasOwn(calls[2], 'intent'), false);
  assert.equal(calls[3].intent, 'interactive');
});

test('requestAddress inspects extra session and workspace ID fields without changing primary address semantics', () => {
  const full = requestAddress({
    args: {
      request: {
        address: { childSessionId: 'child-1' },
        agentId: 'agent-1',
        sessionIds: ['s-arr-1', ' s-arr-2 ', 's-arr-1', ''],
        sourceSessionId: 'src-1',
        preferredSessionId: 'pref-1',
        beforeSessionId: 'before-s',
        afterSessionId: 'after-s',
        rootSessionId: 'root-s',
        anchorSessionId: 'anchor-s',
        mainSessionId: 'main-s',
        beforeWorkspaceId: 'ws-before',
        afterWorkspaceId: 'ws-after',
        sourceWorkspaceId: 'ws-source',
      },
    },
  });
  assert.deepEqual(full, {
    targetKey: null,
    clientSessionKey: null,
    sessionId: 'child-1',
    parentSessionId: null,
    workspaceId: null,
    extraSessionIds: ['agent-1', 'src-1', 'pref-1', 'before-s', 'after-s', 'root-s', 'anchor-s', 'main-s', 's-arr-1', 's-arr-2'],
    extraWorkspaceIds: ['ws-before', 'ws-after', 'ws-source'],
  });

  // Only beforeWorkspaceId present -> primary fields remain null, extraWorkspaceIds captures it.
  const reorder = requestAddress({ beforeWorkspaceId: 'a'.repeat(64) });
  assert.equal(reorder.sessionId, null);
  assert.equal(reorder.workspaceId, null);
  assert.deepEqual(reorder.extraSessionIds, []);
  assert.deepEqual(reorder.extraWorkspaceIds, ['a'.repeat(64)]);
});

test('bot-addresses maps all nested containers, memberSessionIds/formerSessionIds, and openTabSessionIds while leaving bodies and logical ids intact', async () => {
  const { botReply, botRequest } = require('./bot-addresses');
  const bind = (id) => `tgt:${id}`;
  const resolve = (id, logical) => {
    if (id.startsWith('tgt:')) return id.slice(4);
    if (logical) return id;
    throw new Error(`unexpected unbound session id: ${id}`);
  };

  // 1. All 19 newly added CHILDREN containers in botReply.
  const nestedContainers = [
    'finished', 'recent', 'workspaceChats', 'rows', 'group', 'groups', 'members', 'threads',
    'closed', 'messages', 'turns', 'kickoff', 'crew', 'adoption', 'adoptions', 'inProgress', 'completed', 'anchor', 'card',
  ];
  /** @type {Record<string, any>} */
  const replyPayload = {};
  for (const key of nestedContainers) {
    replyPayload[key] = key === 'group' || key === 'kickoff' || key === 'crew' || key === 'adoption' || key === 'anchor' || key === 'card'
      ? { sessionId: `s-${key}`, chatId: `logical-${key}`, text: `raw-${key}`, output: { sessionId: `untouched-${key}` } }
      : [{ sessionId: `s-${key}`, chatId: `logical-${key}`, body: { sessionId: `untouched-${key}` } }];
  }
  const projected = botReply({ ok: true, result: replyPayload }, bind).result;
  for (const key of nestedContainers) {
    const entry = Array.isArray(projected[key]) ? projected[key][0] : projected[key];
    assert.equal(entry.sessionId, `tgt:s-${key}`, `${key}.sessionId must map`);
    assert.equal(entry.chatId, `logical-${key}`, `${key}.chatId logical id must stay intact`);
    const untouched = entry.output ?? entry.body;
    assert.equal(untouched.sessionId, `untouched-${key}`, `${key} body/output must stay untouched`);
  }

  // 1b. sweepQuiet reply (openTabSessionIds + closed), groups.read reply (messages[].turns[]), and string-map workspaceChats.
  const extraReply = botReply({
    ok: true,
    result: {
      openTabSessionIds: ['s-open-1', 's-open-2', ''],
      closed: [{ botId: 'botA', sessionId: 's-closed-1', reason: 'quiet' }],
      messages: [{
        id: 'msg-1',
        content: { sessionId: 'msg-body-stay' },
        turns: [{ operationId: 'op-1', sessionId: 's-turn-1', reply: 'turn-reply-stay' }],
      }],
      workspaceChats: {
        '/ws/alpha': 's-ws-a',
        '/ws/beta': ['s-ws-b1', 's-ws-b2', ''],
        '/ws/gamma': { sessionId: 's-ws-g', body: { sessionId: 'ws-body-stay' } },
      },
    },
  }, bind).result;
  assert.deepEqual(extraReply.openTabSessionIds, ['tgt:s-open-1', 'tgt:s-open-2', '']);
  assert.deepEqual(extraReply.closed, [{ botId: 'botA', sessionId: 'tgt:s-closed-1', reason: 'quiet' }]);
  assert.deepEqual(extraReply.messages, [{
    id: 'msg-1',
    content: { sessionId: 'msg-body-stay' },
    turns: [{ operationId: 'op-1', sessionId: 'tgt:s-turn-1', reply: 'turn-reply-stay' }],
  }]);
  assert.deepEqual(extraReply.workspaceChats, {
    '/ws/alpha': 'tgt:s-ws-a',
    '/ws/beta': ['tgt:s-ws-b1', 'tgt:s-ws-b2', ''],
    '/ws/gamma': { sessionId: 'tgt:s-ws-g', body: { sessionId: 'ws-body-stay' } },
  });
  assert.deepEqual(botRequest({
    workspaceChats: {
      '/ws/alpha': 'tgt:s-ws-a',
      '/ws/beta': ['tgt:s-ws-b1', 'tgt:s-ws-b2', ''],
      '/ws/gamma': { sessionId: 'tgt:nested-stay' },
    },
  }, resolve), {
    workspaceChats: {
      '/ws/alpha': 's-ws-a',
      '/ws/beta': ['s-ws-b1', 's-ws-b2', ''],
      '/ws/gamma': { sessionId: 'tgt:nested-stay' },
    },
  });

  // 2. Deep group payloads + memberSessionIds/formerSessionIds (both map and array forms) + metadata preservation.
  const groupReply = botReply({
    ok: true,
    result: {
      groups: [{
        id: 'grp-1',
        memberSessionIds: {
          botA: 's-a-main',
          'botA:thread-1': ['s-a-t1', 's-a-t2'],
          __replyModeCoordinatorBotId__: 'botA',
        },
        formerSessionIds: {
          botA: ['s-a-old-1', 's-a-old-2'],
          botB: 's-b-old-1',
        },
        members: [{ sessionId: 's-mem-1' }],
        threads: [{ id: 'thread-1', anchor: { sessionId: 's-anchor-1' } }],
      }],
      memberSessionIds: ['s-arr-m1', 's-arr-m2', ''],
      formerSessionIds: ['s-arr-f1'],
      files: [{ path: 'a.txt', sessionId: 'file-stay', memberSessionIds: ['stay'] }],
      text: 'message body untouched',
      content: { sessionId: 'body-stay', openTabSessionIds: ['stay'] },
      modelOutput: { sessionId: 'output-stay' },
      toolCall: { args: { sessionId: 'tool-stay' } },
    },
  }, bind).result;

  assert.deepEqual(groupReply.groups[0].memberSessionIds, {
    botA: 'tgt:s-a-main',
    'botA:thread-1': ['tgt:s-a-t1', 'tgt:s-a-t2'],
    __replyModeCoordinatorBotId__: 'botA',
  });
  assert.deepEqual(groupReply.groups[0].formerSessionIds, {
    botA: ['tgt:s-a-old-1', 'tgt:s-a-old-2'],
    botB: 'tgt:s-b-old-1',
  });
  assert.equal(groupReply.groups[0].members[0].sessionId, 'tgt:s-mem-1');
  assert.equal(groupReply.groups[0].threads[0].anchor.sessionId, 'tgt:s-anchor-1');
  assert.deepEqual(groupReply.memberSessionIds, ['tgt:s-arr-m1', 'tgt:s-arr-m2', '']);
  assert.deepEqual(groupReply.formerSessionIds, ['tgt:s-arr-f1']);
  assert.deepEqual(groupReply.files, [{ path: 'a.txt', sessionId: 'file-stay', memberSessionIds: ['stay'] }]);
  assert.equal(groupReply.text, 'message body untouched');
  assert.deepEqual(groupReply.content, { sessionId: 'body-stay', openTabSessionIds: ['stay'] });
  assert.deepEqual(groupReply.modelOutput, { sessionId: 'output-stay' });
  assert.deepEqual(groupReply.toolCall, { args: { sessionId: 'tool-stay' } });

  // 3. botRequest reverse maps memberSessionIds, formerSessionIds (map & array), and openTabSessionIds.
  assert.deepEqual(botRequest({
    memberSessionIds: groupReply.groups[0].memberSessionIds,
    formerSessionIds: groupReply.groups[0].formerSessionIds,
    openTabSessionIds: ['tgt:tab-1', 'tgt:tab-2', ''],
    chatId: 'logical-home',
    content: { sessionId: 'tgt:leave-body-alone', openTabSessionIds: ['tgt:leave-alone'] },
  }, resolve), {
    memberSessionIds: {
      botA: 's-a-main',
      'botA:thread-1': ['s-a-t1', 's-a-t2'],
      __replyModeCoordinatorBotId__: 'botA',
    },
    formerSessionIds: {
      botA: ['s-a-old-1', 's-a-old-2'],
      botB: 's-b-old-1',
    },
    openTabSessionIds: ['tab-1', 'tab-2', ''],
    chatId: 'logical-home',
    content: { sessionId: 'tgt:leave-body-alone', openTabSessionIds: ['tgt:leave-alone'] },
  });
  assert.deepEqual(botRequest({
    memberSessionIds: ['tgt:s-arr-m1', 'tgt:s-arr-m2'],
    formerSessionIds: ['tgt:s-arr-f1'],
  }, resolve), {
    memberSessionIds: ['s-arr-m1', 's-arr-m2'],
    formerSessionIds: ['s-arr-f1'],
  });

  // 4. End-to-end registry round-trip enforces per-target binding for mapped collections.
  const sent = [];
  const registry = createEnvironmentRegistry({ sessionKey: (key, id) => `${key}:${id}` });
  const a = registry.register({
    targetKey: 'acctA', targetRef: { kind: 'primary-cloud', targetKey: 'acctA' },
    gatewayOrigin: 'http://127.0.0.1:8081', gatewayToken: 'tok-a',
    relay: {
      async botsRpc(method, params) {
        sent.push([method, params]);
        if (method === 'bots.groups.list') {
          return { ok: true, result: { groups: [{ id: 'g1', memberSessionIds: { botA: 'native-m1' }, formerSessionIds: { botA: ['native-f1'] } }] } };
        }
        return { ok: true, result: { ok: true } };
      },
    },
  });
  const b = registry.register({
    targetKey: 'acctB', targetRef: { kind: 'other-cloud', targetKey: 'acctB' },
    gatewayOrigin: 'http://127.0.0.1:8081', gatewayToken: 'tok-b',
    relay: { async botsRpc() { return { ok: true, result: { ok: true } }; } },
  });
  const listOut = (await a.botsRpc('bots.groups.list')).result;
  assert.equal(listOut.groups[0].memberSessionIds.botA, 'acctA:native-m1');
  assert.deepEqual(listOut.groups[0].formerSessionIds.botA, ['acctA:native-f1']);
  await a.botsRpc('bots.chats.sweepQuiet', { openTabSessionIds: ['acctA:native-m1', 'acctA:native-f1'] });
  assert.deepEqual(sent.at(-1), ['bots.chats.sweepQuiet', { openTabSessionIds: ['native-m1', 'native-f1'] }]);
  await assert.rejects(
    b.botsRpc('bots.chats.sweepQuiet', { openTabSessionIds: ['acctA:native-m1'] }),
    { code: 'SESSION_TARGET_CONFLICT' },
  );
  await assert.rejects(
    b.botsRpc('bots.groups.update', { memberSessionIds: { botA: 'acctA:native-m1' } }),
    { code: 'SESSION_TARGET_CONFLICT' },
  );
  await assert.rejects(
    b.botsRpc('bots.groups.update', { formerSessionIds: ['acctA:native-f1'] }),
    { code: 'SESSION_TARGET_CONFLICT' },
  );

  // 5. Work-item originSessionId and askedInConversation round-trip without mutating logical chatId or prose/content fields.
  const itemReply = botReply({
    ok: true,
    result: {
      item: {
        uid: 'item-1',
        chatId: 'logical-item-chat',
        originSessionId: 's-origin-1',
        askedInConversation: 's-asked-1',
        description: 'originSessionId: s-origin-1',
        content: { originSessionId: 'stay-in-body', askedInConversation: 'stay-in-body' },
      },
    },
  }, bind).result;
  assert.equal(itemReply.item.originSessionId, 'tgt:s-origin-1');
  assert.equal(itemReply.item.askedInConversation, 'tgt:s-asked-1');
  assert.equal(itemReply.item.chatId, 'logical-item-chat');
  assert.equal(itemReply.item.description, 'originSessionId: s-origin-1');
  assert.deepEqual(itemReply.item.content, { originSessionId: 'stay-in-body', askedInConversation: 'stay-in-body' });
  assert.deepEqual(botRequest({
    chatId: 'logical-item-chat',
    originSessionId: 'tgt:s-origin-1',
    askedInConversation: 'tgt:s-asked-1',
    description: 'askedInConversation: tgt:s-asked-1',
    content: { originSessionId: 'tgt:stay-in-body', askedInConversation: 'tgt:stay-in-body' },
  }, resolve), {
    chatId: 'logical-item-chat',
    originSessionId: 's-origin-1',
    askedInConversation: 's-asked-1',
    description: 'askedInConversation: tgt:s-asked-1',
    content: { originSessionId: 'tgt:stay-in-body', askedInConversation: 'tgt:stay-in-body' },
  });
});

test('only the Harness missing-method response marks ensureBlank unavailable', async () => {
  const responses = [
    new Response('not found', { status: 404 }),
    new Response('not found', { status: 404 }),
    new Response('404 Not Found', { status: 404 }),
    Response.json({ error: { code: 'workspace/not-found', message: 'missing' } }, { status: 404 }),
    new Response('not found', { status: 403 }),
  ];
  const registry = createEnvironmentRegistry({
    fetchImpl: async () => responses.shift() ?? assert.fail('unexpected retry'),
  });
  const client = registry.register({
    targetKey: 'cloud', generationId: 1, targetRef: { kind: 'primary-cloud' },
    gatewayOrigin: 'http://127.0.0.1:4999', gatewayToken: 'test',
  });
  const ensure = () => client.rpc.call('/api', 'session/ensureBlank');
  await assert.rejects(ensure(), { code: 'ENV_RPC_METHOD_NOT_FOUND' });
  await assert.rejects(client.rpc.call('/api', 'session/create'), { code: 'ENV_RPC_HTTP_404' });
  await assert.rejects(ensure(), { code: 'ENV_RPC_HTTP_404' });
  await assert.rejects(ensure(), { code: 'workspace/not-found' });
  await assert.rejects(ensure(), { code: 'ENV_RPC_HTTP_403' });
  registry.unregister('cloud', 1);
});
