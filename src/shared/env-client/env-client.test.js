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
