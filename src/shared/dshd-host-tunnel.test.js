'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  HOST_RPC_METHODS,
  isAllowedHostMethod,
  assertLoopbackHarnessOrigin,
  hostRpcTarget,
  hostRpcPayload,
  forwardHostRpc,
  forwardHostRespond,
  HARNESS_DOWN_MESSAGE,
  slimHostRpcValue,
} = require('./dshd-host-tunnel');

test('allowlist includes session/workspace/host browse and excludes privileged methods', () => {
  assert.equal(isAllowedHostMethod('session.list'), true);
  assert.equal(isAllowedHostMethod('session.selectModel'), true);
  assert.equal(isAllowedHostMethod('workspace.archiveSession'), true);
  assert.equal(isAllowedHostMethod('host.listDirectory'), true);
  assert.equal(isAllowedHostMethod('host.createDirectory'), true);
  assert.equal(isAllowedHostMethod('host.pickDirectory'), false);
  assert.equal(isAllowedHostMethod('host.openPath'), false);
  assert.equal(isAllowedHostMethod('settings.describe'), true);
  assert.equal(isAllowedHostMethod('credentials.set'), true);
  assert.equal(isAllowedHostMethod('credentials.get'), false);
  assert.equal(isAllowedHostMethod('workspaceFiles.readBytes'), false);
  assert.equal(isAllowedHostMethod('workspaceFiles.readImage'), true);
  assert.equal(isAllowedHostMethod('pluginManager.waitForInstall'), true);
  assert.deepEqual(hostRpcPayload('pluginManager.waitForInstall', { args: { requestId: 'pending-install' } }),
    { args: { requestId: 'pending-install' } });
  assert.equal(isAllowedHostMethod('llm.discoverModels'), false);
  assert.equal(isAllowedHostMethod('mcpServers/list'), false);
  assert.equal(isAllowedHostMethod('commands/list'), true);
  assert.equal(isAllowedHostMethod('commands/execute'), true);
  assert.equal(HOST_RPC_METHODS.has('session.prompt'), true);
});

test('session list forwards every row but excludes unused heavyweight projections', async () => {
  const values = {
    title: 'A session', modelSelection: { provider: 'p', model: 'm' },
    permissions: { currentValue: 'workspace-write' }, plan: { active: true },
    sessionListMetadata: { title: 'A session' },
    usagePanel: { details: 'x'.repeat(150_000) },
    contextBreakdown: { text: 'y'.repeat(50_000) },
  };
  const items = Array.from({ length: 3 }, (_, index) => ({
    sessionId: `s-${index}`, cwd: '/repo', running: index === 0,
    blank: index === 1, parentSessionId: index === 2 ? 's-0' : '',
    projections: { version: 1, values },
  }));
  const result = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080', method: 'session.list', payload: {},
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      return new Response(JSON.stringify({
        type: 'server-response', rpcId: request.rpcId,
        result: { ok: true, value: { items, cursor: 'unchanged' } },
      }));
    },
  });
  assert.equal(result.value.items.length, items.length);
  assert.equal(result.value.cursor, 'unchanged');
  for (const [index, item] of result.value.items.entries()) {
    assert.deepEqual({ ...item, projections: undefined }, { ...items[index], projections: undefined });
    assert.deepEqual(Object.keys(item.projections.values).sort(), ['sessionListMetadata', 'title']);
    assert.equal(item.projections.version, 1);
    assert.equal(item.projections.values.title, values.title);
  }
  assert.ok(JSON.stringify(result.value).length < 3000, 'catalog bandwidth budget exceeded');
  assert.ok(values.usagePanel.details.length > 0, 'must not mutate the host projections');
});

test('catalog slimming never strips the open session model, permission or plan details', () => {
  const projections = { values: {
    title: 'Session', modelSelection: { next: { provider: 'p', model: 'm' } },
    permissions: { currentValue: 'workspace-write' }, plan: { active: true },
  } };
  const detail = { events: [], projections };
  assert.equal(slimHostRpcValue('session.history', detail).projections, projections);
  for (const method of ['session.create', 'session.search', 'session.models']) {
    assert.equal(slimHostRpcValue(method, detail), detail);
  }
});

test('assertLoopbackHarnessOrigin rejects empty, non-http, and non-loopback origins', () => {
  assert.throws(() => assertLoopbackHarnessOrigin(''), /请先启动桌面端/);
  assert.throws(() => assertLoopbackHarnessOrigin('https://127.0.0.1:3080'), /loopback/);
  assert.throws(() => assertLoopbackHarnessOrigin('http://example.com:3080'), /loopback/);
  assert.throws(() => assertLoopbackHarnessOrigin('http://192.168.1.2:3080'), /loopback/);
  assert.equal(assertLoopbackHarnessOrigin('http://127.0.0.1:3080'), 'http://127.0.0.1:3080');
  assert.equal(assertLoopbackHarnessOrigin('http://localhost:3080/'), 'http://localhost:3080');
});

test('forwardHostRpc rejects methods outside the allowlist without calling fetch', async () => {
  let called = 0;
  await assert.rejects(
    () => forwardHostRpc({
      origin: 'http://127.0.0.1:3080',
      method: 'credentials.get',
      payload: {},
      fetchImpl: async () => {
        called += 1;
        return new Response('{}');
      },
    }),
    /不允许/,
  );
  assert.equal(called, 0);
});

test('forwardHostRpc pins Host, strips Origin/Referer/Cookie/sec-fetch, and refuses gzip', async () => {
  /** @type {Request | null} */
  let seen = null;
  const result = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'session.list',
    payload: { cursor: 'x' },
    fetchImpl: async (url, init) => {
      seen = new Request(url, init);
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: JSON.parse(init.body).rpcId,
        result: { ok: true, value: { items: [] } },
      }), { headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(result.ok, true);
  assert.ok(seen);
  assert.equal(new URL(seen.url).pathname, '/api/session/list');
  assert.equal(seen.headers.get('host'), '127.0.0.1:3080');
  assert.equal(seen.headers.get('origin'), null);
  assert.equal(seen.headers.get('referer'), null);
  assert.equal(seen.headers.get('cookie'), null);
  assert.equal(seen.headers.get('sec-fetch-site'), null);
  assert.equal(seen.headers.get('accept-encoding'), 'identity');
  const body = JSON.parse(await seen.clone().text());
  assert.equal(body.type, 'client-request');
  assert.equal(body.method, 'session/list');
  assert.deepEqual(body.payload.args, { _request: { cursor: 'x' } });
});

test('hostRpcTarget maps dotted SPA names onto 0.1.2 slash endpoints', () => {
  assert.deepEqual(hostRpcTarget('session.list'), { path: '/api/session/list', wireMethod: 'session/list' });
  assert.deepEqual(hostRpcTarget('session.history'), { path: '/api/session/page', wireMethod: 'session/page' });
  assert.equal(isAllowedHostMethod('session.projections'), true);
  assert.deepEqual(hostRpcTarget('session.projections'), { path: '/api/session/projections', wireMethod: 'session/projections' });
  assert.deepEqual(hostRpcTarget('session.models'), { path: '/api/session/modelCatalog', wireMethod: 'session/modelCatalog' });
  assert.deepEqual(hostRpcTarget('host.describe'), { path: '/api/host/describe', wireMethod: 'host/describe' });
  assert.deepEqual(hostRpcTarget('host.listDirectory'), { path: '/api/directoryPicker/list', wireMethod: 'directoryPicker/list' });
  assert.deepEqual(hostRpcTarget('host.createDirectory'), { path: '/api/directoryPicker/createDirectory', wireMethod: 'directoryPicker/createDirectory' });
  assert.deepEqual(hostRpcTarget('agentPreset.list'), { path: '/api/agentPresets/list', wireMethod: 'agentPresets/list' });
  assert.deepEqual(hostRpcTarget('agentPreset.select'), { path: '/api/agentPresets/select', wireMethod: 'agentPresets/select' });
  assert.equal(isAllowedHostMethod('agentPreset.select'), true);
  assert.equal(isAllowedHostMethod('agentPresets/select'), false);
  assert.deepEqual(hostRpcTarget('commands/list'), { path: '/api/commands/list', wireMethod: 'commands/list' });
});

test('hostRpcPayload wraps a bare object as Typert args', () => {
  assert.deepEqual(hostRpcPayload('session.list', {}), { args: { _request: {} } });
  assert.deepEqual(hostRpcPayload('session.search', { query: 'x' }), { args: { request: { query: 'x' } } });
  assert.deepEqual(hostRpcPayload('session.models', { sessionId: 's1' }), { args: {} });
  assert.deepEqual(hostRpcPayload('session.projections', { sessionId: 's1' }), { args: { request: { sessionId: 's1' } } });
  const prompt = hostRpcPayload('session.prompt', { sessionId: 's1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] });
  assert.equal(prompt.args.request.sessionId, 's1');
  assert.equal(prompt.args.request.mode, 'queue');
  assert.match(prompt.args.request.requestId, /^[0-9a-f-]{36}$/);
  const command = { args: { agentId: 's1', line: '/plan off', submittedAttachments: [] } };
  assert.deepEqual(hostRpcPayload('commands/execute', command), command);
  assert.deepEqual(hostRpcPayload('host.listDirectory', {}), { args: {} });
  assert.deepEqual(hostRpcPayload('host.listDirectory', { path: 'C:/Ai' }), { args: { path: 'C:/Ai' } });
  assert.deepEqual(hostRpcPayload('host.createDirectory', { path: 'C:/Ai', name: 'tmp' }), { args: { path: 'C:/Ai', name: 'tmp' } });
  assert.deepEqual(hostRpcPayload('agentPreset.select', { agentId: 's1', agentPreset: 'chat' }), { args: { agentId: 's1', agentPreset: 'chat' } });
  assert.deepEqual(hostRpcPayload('agentPreset.select', { args: { agentId: 's1', agentPreset: 'ptc' } }), { args: { agentId: 's1', agentPreset: 'ptc' } });
});

test('agentPreset.select tunnel forwards owner switch and propagates locked errors without joining Cloud Share allowlists', async () => {
  const { CLOUD_SHARE_SESSION_READ_METHODS, CLOUD_SHARE_SESSION_RUN_METHODS } = require('./dshd-host-rpc-spec');
  assert.equal(CLOUD_SHARE_SESSION_READ_METHODS.has('agentPreset.select'), false);
  assert.equal(CLOUD_SHARE_SESSION_RUN_METHODS.has('agentPreset.select'), false);
  assert.equal(CLOUD_SHARE_SESSION_RUN_METHODS.has('host.session.agentPreset.select'), false);

  /** @type {Request | null} */
  let seen = null;
  const selected = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'agentPreset.select',
    payload: { agentId: 'session-1', agentPreset: 'chat' },
    cookie: 'dsh-browser-session=owner-cookie',
    fetchImpl: async (url, init) => {
      seen = new Request(url, init);
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: JSON.parse(init.body).rpcId,
        result: { ok: true, value: 'chat' },
      }), { headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(selected.ok, true);
  assert.equal(selected.value, 'chat');
  assert.ok(seen);
  assert.equal(new URL(seen.url).pathname, '/api/agentPresets/select');
  assert.equal(seen.headers.get('cookie'), 'dsh-browser-session=owner-cookie');
  const wire = JSON.parse(await seen.clone().text());
  assert.equal(wire.method, 'agentPresets/select');
  assert.deepEqual(wire.payload.args, { agentId: 'session-1', agentPreset: 'chat' });

  const locked = /** @type {{ ok: boolean, error?: { code?: string, message?: string } }} */ (await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'agentPreset.select',
    payload: { agentId: 'session-1', agentPreset: 'minimal' },
    fetchImpl: async (_url, init) => new Response(JSON.stringify({
      type: 'server-response',
      rpcId: JSON.parse(init.body).rpcId,
      result: { ok: false, error: { code: 'agent-preset/locked', message: 'agent preset is locked after the first turn' } },
    }), { headers: { 'content-type': 'application/json' } }),
  }));
  assert.equal(locked.ok, false);
  assert.equal(locked.error?.code, 'agent-preset/locked');

  await assert.rejects(
    forwardHostRpc({
      origin: 'http://127.0.0.1:3080',
      method: 'agentPresets/select',
      payload: { agentId: 'session-1', agentPreset: 'chat' },
      fetchImpl: async () => { throw new Error('must not reach host'); },
    }),
    /host 方法不允许转发/,
  );
});

test('forwardHostRpc attaches the desktop-redeemed harness Cookie and still strips phone cookies', async () => {
  /** @type {Request | null} */
  let seen = null;
  const result = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'session.list',
    payload: {},
    cookie: 'dsh-browser-session=abc123\r\nX-Injected: 1',
    fetchImpl: async (url, init) => {
      seen = new Request(url, init);
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: JSON.parse(init.body).rpcId,
        result: { ok: true, value: { items: [] } },
      }), { headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(result.ok, true);
  assert.ok(seen);
  assert.equal(seen.headers.get('cookie'), 'dsh-browser-session=abc123');
  assert.equal(seen.headers.get('x-injected'), null);
  assert.equal(seen.headers.get('origin'), null);
});

function fakeRemoteMuxWebSocket(onOpenSend) {
  return class FakeRemoteMuxWebSocket {
    constructor(url, protocols, options) {
      this.url = url;
      this.ctorArgs = [url, protocols, options];
      this.protocols = protocols;
      this.options = options && typeof options === 'object' ? options : (protocols && !Array.isArray(protocols) ? protocols : {});
      this.readyState = 0;
      this.sent = [];
      this.listeners = { open: [], message: [], error: [], close: [] };
      queueMicrotask(() => {
        this.readyState = 1;
        for (const fn of this.listeners.open) fn();
      });
    }

    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    }

    removeEventListener(type, fn) {
      this.listeners[type] = (this.listeners[type] || []).filter((item) => item !== fn);
    }

    send(text) {
      const frame = JSON.parse(text);
      this.sent.push(frame);
      if (frame.type === 'open' && typeof onOpenSend === 'function') {
        queueMicrotask(() => onOpenSend(this, frame));
      }
    }

    emit(type, event) {
      for (const fn of this.listeners[type] || []) fn(event);
    }

    close() {
      this.readyState = 3;
    }
  };
}

test('forwardHostRpc fills workspace.list from workspace/follow baseline when unary 404s', async () => {
  let muxSocket = null;
  const FakeWs = fakeRemoteMuxWebSocket((socket, open) => {
    muxSocket = socket;
    assert.equal(open.endpoint, 'workspace/follow');
    assert.deepEqual(open.payload, { args: {} });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'item',
        streamId: open.streamId,
        value: {
          type: 'baseline',
          value: {
            items: [{
              workspaceId: 'ws-1',
              title: 'Deepseek-Harness-Desktop',
              path: 'C:/Ai/Deepseek-Harness-Desktop',
              sessionIds: ['s-pong'],
            }],
            archivedSessionIds: ['s-old'],
            pinnedSessionIds: ['s-pong'],
            scratchCwd: 'C:/Users/t/.dsh/no-workspace',
          },
        },
      }),
    });
  });
  const result = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'workspace.list',
    payload: {},
    cookie: 'dsh-browser-session=follow-cookie',
    fetchImpl: async () => new Response('not found', { status: 404 }),
    WebSocketImpl: FakeWs,
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.items[0].title, 'Deepseek-Harness-Desktop');
  assert.deepEqual(result.value.items[0].sessionIds, ['s-pong']);
  assert.deepEqual(result.value.archivedSessionIds, ['s-old']);
  assert.deepEqual(result.value.pinnedSessionIds, ['s-pong']);
  // The phone lists against the same scratch cwd the desktop sidebar uses.
  assert.equal(result.value.scratchCwd, 'C:/Users/t/.dsh/no-workspace');
  assert.ok(muxSocket);
  assert.equal(new URL(muxSocket.url).pathname, '/api/remote.mux');
  assert.deepEqual(muxSocket.ctorArgs[1], { headers: { Cookie: 'dsh-browser-session=follow-cookie' } });
  assert.equal(muxSocket.ctorArgs[2], undefined);
  assert.equal(muxSocket.options.headers.Cookie, 'dsh-browser-session=follow-cookie');
  assert.equal(muxSocket.sent.some((frame) => frame.type === 'cancel'), true);
});

test('forwardHostRpc does not invent an empty workspace.list when follow baseline omits items', async () => {
  await assert.rejects(
    () => forwardHostRpc({
      origin: 'http://127.0.0.1:3080',
      method: 'workspace.list',
      payload: {},
      fetchImpl: async () => new Response('not found', { status: 404 }),
      WebSocketImpl: fakeRemoteMuxWebSocket((socket, open) => {
        socket.emit('message', {
          data: JSON.stringify({
            type: 'item',
            streamId: open.streamId,
            value: {
              type: 'baseline',
              value: { archivedSessionIds: [] },
            },
          }),
        });
      }),
    }),
    /workspace follow missing baseline/,
  );
});

test('forwardHostRpc does not invent an empty workspace.list when follow is missing', async () => {
  await assert.rejects(
    () => forwardHostRpc({
      origin: 'http://127.0.0.1:3080',
      method: 'workspace.list',
      payload: {},
      fetchImpl: async () => new Response('not found', { status: 404 }),
      WebSocketImpl: fakeRemoteMuxWebSocket((socket, open) => {
        socket.emit('message', {
          data: JSON.stringify({
            type: 'error',
            streamId: open.streamId,
            error: { code: 'gateway/not-found', message: 'no follow', details: {} },
          }),
        });
      }),
    }),
    /no follow|workspace follow/,
  );
});

test('forwardHostRpc posts directoryPicker/list with a bare path and adapts createDirectory string', async () => {
  /** @type {Request | null} */
  let listed = null;
  const listResult = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'host.listDirectory',
    payload: { path: 'C:/Ai' },
    fetchImpl: async (url, init) => {
      listed = new Request(url, init);
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: JSON.parse(init.body).rpcId,
        result: { ok: true, value: { path: 'C:/Ai', crumbs: [], entries: [] } },
      }), { headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(listResult.ok, true);
  assert.equal(new URL(listed.url).pathname, '/api/directoryPicker/list');
  assert.deepEqual(JSON.parse(await listed.clone().text()).payload.args, { path: 'C:/Ai' });

  const created = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'host.createDirectory',
    payload: { path: 'C:/Ai', name: 'tmp' },
    fetchImpl: async (_url, init) => new Response(JSON.stringify({
      type: 'server-response',
      rpcId: JSON.parse(init.body).rpcId,
      result: { ok: true, value: 'C:/Ai/tmp' },
    }), { headers: { 'content-type': 'application/json' } }),
  });
  assert.equal(created.ok, true);
  assert.deepEqual(created.value, { path: 'C:/Ai/tmp' });
});

test('forwardHostRpc does not invent an empty directory listing when picker 404s', async () => {
  await assert.rejects(
    () => forwardHostRpc({
      origin: 'http://127.0.0.1:3080',
      method: 'host.listDirectory',
      payload: { path: 'C:/Ai' },
      fetchImpl: async () => new Response('not found', { status: 404 }),
    }),
    /host HTTP 404/,
  );
});

test('forwardHostRpc posts Typert commands/execute under /api/commands/execute', async () => {
  const submittedAttachments = [
    { type: 'image', mediaType: 'image/png', data: 'YWJj' },
    { type: 'file', receiptId: 'receipt-1' },
  ];
  /** @type {Request | null} */
  let seen = null;
  const result = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'commands/execute',
    payload: { args: { agentId: 's1', line: '/inspect', submittedAttachments } },
    fetchImpl: async (url, init) => {
      seen = new Request(url, init);
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: JSON.parse(init.body).rpcId,
        result: { ok: true, value: { commandId: 'cmd-1', result: { kind: 'success' } } },
      }), { headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.commandId, 'cmd-1');
  assert.ok(seen);
  assert.equal(new URL(seen.url).pathname, '/api/commands/execute');
  const commandBody = JSON.parse(await seen.clone().text());
  assert.equal(commandBody.method, 'commands/execute');
  assert.deepEqual(commandBody.payload.args, { agentId: 's1', line: '/inspect', submittedAttachments });
});

test('forwardHostRpc fails visibly when harness origin is empty', async () => {
  await assert.rejects(
    () => forwardHostRpc({ origin: '', method: 'session.list', payload: {} }),
    new RegExp(HARNESS_DOWN_MESSAGE),
  );
});

test('forwardHostRespond posts /api/respond without browser Origin', async () => {
  /** @type {Request | null} */
  let seen = null;
  await forwardHostRespond({
    origin: 'http://127.0.0.1:3099',
    rpcId: 'rpc-1',
    value: { sessionId: 's', approvalId: 'a', outcome: 'allowed-once' },
    fetchImpl: async (url, init) => {
      seen = new Request(url, init);
      return new Response(JSON.stringify({ type: 'rpc-receipt', rpcId: 'rpc-1' }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.ok(seen);
  assert.equal(new URL(seen.url).pathname, '/api/respond');
  assert.equal(seen.headers.get('origin'), null);
  assert.equal(seen.headers.get('host'), '127.0.0.1:3099');
  const body = JSON.parse(await seen.clone().text());
  assert.equal(body.type, 'client-response');
  assert.equal(body.rpcId, 'rpc-1');
});

test('Gateway approval reply carries the active event generation and only its decision', async () => {
  let request;
  const rpcId = 'remote-event:' + JSON.stringify({ clientId: 'client-1', eventId: 'event-1', origin: 'http://example.com' });
  await forwardHostRespond({ origin: 'http://127.0.0.1:3099', cookie: 'dsh-auth-x=test', rpcId,
    value: { sessionId: 's', approvalId: 'a', outcome: 'allowed-once' },
    fetchImpl: async (url, init) => {
      request = { url: String(url), headers: init.headers, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ type: 'server-response', rpcId: request.body.rpcId, result: { ok: true } }));
    } });
  assert.equal(request.url, 'http://127.0.0.1:3099/api/$events/result');
  assert.equal(request.body.method, '$events/result');
  assert.deepEqual(request.body.payload, { args: { clientId: 'client-1', eventId: 'event-1', outcome: { kind: 'result', value: 'allowed-once' } } });
  await assert.rejects(() => forwardHostRespond({ origin: 'http://127.0.0.1:3099', rpcId, value: { outcome: 'anything' } }), /outcome/);
});

test('slimHostRpcValue drops assistant/chunk from session.history', () => {
  const value = {
    hasMore: true,
    events: [
      { event: { type: 'user/message', seq: 1 } },
      { event: { type: 'assistant/chunk', seq: 2 } },
      { event: { type: 'assistant/chunk', seq: 3 } },
      { event: { type: 'assistant/message', seq: 4 } },
    ],
  };
  const slim = slimHostRpcValue('session.history', value);
  assert.deepEqual(slim.events.map((entry) => entry.event.type), ['user/message', 'assistant/message']);
  assert.equal(slim.hasMore, true);
  assert.equal(slimHostRpcValue('session.list', value), value);
});

test('forwardHostRpc maps session.history onto session/page and sends throughSeq only when supplied', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ path: new URL(url).pathname, request: body.payload.args.request });
    return new Response(JSON.stringify({
      type: 'server-response',
      rpcId: body.rpcId,
      result: { ok: true, value: { records: [{ type: 'event', event: { type: 'user/message', seq: 1 } }], hasMore: false } },
    }), { headers: { 'content-type': 'application/json' } });
  };
  const result = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'session.history',
    payload: { sessionId: 's1', maxMessages: 50 },
    fetchImpl,
  });
  assert.deepEqual(seen.map((item) => item.path), ['/api/session/page']);
  assert.equal('throughSeq' in seen[0].request, false);
  assert.deepEqual(seen[0].request, {
    address: { kind: 'session', sessionId: 's1' },
    maxMessages: 50,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.events.map((entry) => entry.event.type), ['user/message']);

  await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'session.history',
    payload: { sessionId: 's1', throughSeq: 7, beforeSeq: 4, maxMessages: 50 },
    fetchImpl,
  });
  assert.deepEqual(seen[1].request, {
    address: { kind: 'session', sessionId: 's1' },
    throughSeq: 7,
    beforeSeq: 4,
    maxMessages: 50,
  });
});

test('session history forwards a durable subagent address and returns host errors without retrying', async () => {
  const address = { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'child', mode: 'unknown' };
  const requests = [];
  const result = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080', method: 'session.history', payload: { sessionId: 'child', address, beforeSeq: 9, maxMessages: 50 },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body.payload.args.request);
      return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId,
        result: { ok: false, error: { code: 'gateway/bad-request', message: 'session history cut 30 exceeds 20' } } }));
    },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.error, { code: 'gateway/bad-request', message: 'session history cut 30 exceeds 20' });
  assert.deepEqual(requests, [
    { address, beforeSeq: 9, maxMessages: 50 },
  ]);
  await assert.rejects(() => forwardHostRpc({ origin: 'http://127.0.0.1:3080', method: 'session.history',
    payload: { address: { kind: 'subagent', childSessionId: 'child', mode: 'unknown' } },
    fetchImpl: () => { throw new Error('invalid addresses must not reach the host'); } }), /无效的会话历史地址/);
});

test('forwardHostRpc slims session.history before returning to the phone', async () => {
  const result = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'session.history',
    payload: { sessionId: 's1', maxMessages: 50 },
    fetchImpl: async (_url, init) => {
      const rpcId = JSON.parse(init.body).rpcId;
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId,
        result: {
          ok: true,
          value: {
            hasMore: false,
            events: [
              { event: { type: 'assistant/chunk', seq: 1 } },
              { event: { type: 'assistant/message', seq: 2 } },
            ],
          },
        },
      }), { headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.events.map((entry) => entry.event.type), ['assistant/message']);
});

test('account notifications methods are allowlisted and forward args payload unchanged', async () => {
  for (const method of [
    'account.getNotifications',
    'account.getNotificationContent',
    'account.reportNotificationEvent',
  ]) {
    assert.equal(isAllowedHostMethod(method), true);
  }
  const seen = [];
  const res = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'account.getNotifications',
    payload: { args: { client: { version: '0.3.17', locale: 'zh' } } },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push({ url, body });
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: body.rpcId,
        result: {
          ok: true,
          value: {
            nextPollAfterSeconds: 300,
            notifications: [{ id: 'notif-1', title: 'Welcome' }],
          },
        },
      }));
    },
  });
  assert.equal(res.ok, true);
  assert.equal(new URL(seen[0].url).pathname, '/api/account/getNotifications');
  assert.deepEqual(seen[0].body.payload, { args: { client: { version: '0.3.17', locale: 'zh' } } });
  assert.equal(res.value.notifications[0].id, 'notif-1');
});

test('Wave 2 host methods are allowlisted and map wire formats accurately', async () => {
  const wave2Methods = [
    'workspace.pinSession', 'workspace.unpinSession',
    'permissionPresets.catalog', 'permissionPresets.set',
    'userQuestions.answer', 'fileReferences.list', 'sessionReferenceResolver.candidates',
    'fileUploads.upload', 'sessionStatus.mark', 'session.blankReuse', 'conversation.next-prompt',
  ];
  for (const method of wave2Methods) {
    assert.equal(isAllowedHostMethod(method), true, `expected ${method} to be allowlisted`);
  }

  assert.deepEqual(hostRpcTarget('conversation.next-prompt'), {
    path: '/api/conversation.next-prompt',
    wireMethod: 'conversation.next-prompt',
  });
  assert.deepEqual(hostRpcPayload('conversation.next-prompt', { sessionId: 'sess-1' }), { sessionId: 'sess-1' });
  assert.deepEqual(hostRpcPayload('conversation.next-prompt', {
    sessionId: ' sess-1 ',
    force: true,
    skipped: ['  run tests  ', 'check lint', 'run tests', '', '   ', 42, 'x'.repeat(161), 'third', 'fourth', 'fifth', 'sixth'],
    extraUnknown: 'ignored',
  }), {
    sessionId: 'sess-1',
    force: true,
    skipped: ['run tests', 'check lint', 'third', 'fourth', 'fifth'],
  });
  assert.deepEqual(hostRpcPayload('conversation.next-prompt', {
    args: { sessionId: 'sess-2', force: false, skipped: ['   ', 'x'.repeat(161)] },
  }), {
    sessionId: 'sess-2',
    force: false,
  });
  assert.throws(() => hostRpcPayload('conversation.next-prompt', {}), /sessionId/);
  assert.throws(() => hostRpcPayload('conversation.next-prompt', { sessionId: 'sess-1', force: 'yes' }), /force/);
  assert.throws(() => hostRpcPayload('conversation.next-prompt', { sessionId: 'sess-1', skipped: 'not-array' }), /skipped/);

  assert.deepEqual(hostRpcPayload('workspace.pinSession', { sessionId: 'sess-1' }), {
    args: { request: { sessionId: 'sess-1' } },
  });
  assert.deepEqual(hostRpcPayload('permissionPresets.catalog', {}), { args: {} });
  assert.deepEqual(hostRpcPayload('permissionPresets.set', { sessionId: 'sess-1', preset: 'auto' }), {
    args: { request: { sessionId: 'sess-1', preset: 'auto' } },
  });
  assert.deepEqual(hostRpcPayload('session.blankReuse', { sessionId: 'blank-1' }), {
    args: { request: { sessionId: 'blank-1' } },
  });
  assert.deepEqual(hostRpcPayload('session.prompt', {
    sessionId: 'sess-1',
    mode: 'queue',
    content: [{ type: 'text', text: 'edited' }, { type: 'file', receiptId: 'rcpt-1' }],
    editMessageSeq: 42,
  }).args.request.editMessageSeq, 42);
  assert.throws(() => hostRpcPayload('session.prompt', {
    sessionId: 'sess-1',
    content: [{ type: 'text', text: 'bad' }],
    editMessageSeq: 0,
  }), /正整数/);

  const validB64 = Buffer.from('hello world').toString('base64');
  assert.deepEqual(hostRpcPayload('fileUploads.upload', {
    agentId: 'sess-1',
    data: validB64,
    name: 'notes.md',
  }), {
    args: { agentId: 'sess-1', request: { data: validB64, name: 'notes.md' } },
  });
  assert.throws(() => hostRpcPayload('fileUploads.upload', {
    agentId: 'sess-1',
    data: validB64,
    name: '../evil.txt',
  }), /路径分隔符/);
  assert.throws(() => hostRpcPayload('fileUploads.upload', {
    agentId: 'sess-1',
    data: 'not-base64!!!',
  }), /Base64/);
});

test('forwardHostRespond forwards interactive question answers, always-allow, and plan-review cancellation', async () => {
  const outcomes = [];
  const origin = 'http://127.0.0.1:3080';
  const rpcId = 'remote-event:' + JSON.stringify({ clientId: 'c1', eventId: 'ev-q1' });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    outcomes.push(body.payload.args.outcome);
    return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true } }));
  };

  await forwardHostRespond({
    origin, rpcId, fetchImpl,
    value: { answers: [{ id: 'q1', selected: ['Always allow'], custom: 'ok' }] },
  });
  await forwardHostRespond({
    origin, rpcId, fetchImpl,
    value: { cancelled: true },
  });
  assert.deepEqual(outcomes, [
    { kind: 'result', value: { answers: [{ id: 'q1', selected: ['Always allow'], custom: 'ok' }] } },
    { kind: 'rejected', error: { name: 'UserQuestionError', code: 'ASK_CANCELLED', message: 'the user cancelled ask_user_question' } },
  ]);
  await assert.rejects(() => forwardHostRespond({ origin, rpcId, fetchImpl, value: { bad: true } }), /无效/);
});

test('dshd-host-rpc-spec and dshd-host-tunnel public export surfaces stay locked to contract', () => {
  const rpcSpec = require('./dshd-host-rpc-spec');
  const hostTunnel = require('./dshd-host-tunnel');
  assert.deepEqual(Object.keys(rpcSpec).sort(), [
    'CLOUD_SHARE_SESSION_READ_METHODS',
    'CLOUD_SHARE_SESSION_RUN_METHODS',
    'DSH_BOTS_BLOCKED_METHODS',
    'DSH_BOTS_MUTATE_METHODS',
    'DSH_BOTS_READ_METHODS',
    'DSH_BOTS_RPC_METHODS',
    'DSH_BOTS_RPC_WIRE_ALIAS',
    'HOST_RPC_ALIAS',
    'HOST_RPC_ARG_WIRE',
    'HOST_RPC_METHODS',
    'buildRemoteEventOutcome',
    'validateFileUploadPayload',
  ]);
  assert.deepEqual(Object.keys(hostTunnel).sort(), [
    'CLOUD_SHARE_SESSION_READ_METHODS',
    'CLOUD_SHARE_SESSION_RUN_METHODS',
    'DSH_BOTS_BLOCKED_METHODS',
    'DSH_BOTS_MUTATE_METHODS',
    'DSH_BOTS_READ_METHODS',
    'DSH_BOTS_RPC_METHODS',
    'HARNESS_DOWN_MESSAGE',
    'HOST_RPC_METHODS',
    'assertLoopbackHarnessOrigin',
    'forwardDshBotsRpc',
    'forwardHostRespond',
    'forwardHostRpc',
    'forwardRemoteEventResult',
    'hostRpcPayload',
    'hostRpcTarget',
    'isAllowedDshBotsMethod',
    'isAllowedDshBotsMutateMethod',
    'isAllowedDshBotsReadMethod',
    'isAllowedHostMethod',
    'resolveDshBotsWireMethod',
    'sanitizeHarnessCookie',
    'slimHostRpcValue',
  ]);
});

test('wireMode harness preserves native records payload without rewriting to spa events and enforces split dshBots read/mutate allowlists', async () => {
  const {
    DSH_BOTS_READ_METHODS,
    DSH_BOTS_MUTATE_METHODS,
    DSH_BOTS_BLOCKED_METHODS,
    CLOUD_SHARE_SESSION_READ_METHODS,
    CLOUD_SHARE_SESSION_RUN_METHODS,
    isAllowedDshBotsMethod,
    isAllowedDshBotsReadMethod,
    isAllowedDshBotsMutateMethod,
    forwardDshBotsRpc,
  } = require('./dshd-host-tunnel');

  const rawPage = {
    records: [
      { type: 'event', event: { type: 'user/message', seq: 1 } },
      { type: 'event', event: { type: 'assistant/chunk', seq: 2 } },
      { type: 'event', event: { type: 'assistant/message', seq: 3 } },
    ],
    hasMore: true,
    nextBeforeSeq: 1,
    projections: { version: 2, values: { title: 'Native' } },
  };
  const fetchPage = async (_url, init) => {
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({
      type: 'server-response',
      rpcId: body.rpcId,
      result: { ok: true, value: rawPage },
    }), { headers: { 'content-type': 'application/json' } });
  };

  const harnessRes = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'session.history',
    payload: { sessionId: 's1' },
    wireMode: 'harness',
    fetchImpl: fetchPage,
  });
  assert.equal(harnessRes.ok, true);
  assert.equal('events' in harnessRes.value, false, 'harness mode must not rewrite records to events');
  assert.equal(harnessRes.value.nextBeforeSeq, 1);
  assert.deepEqual(harnessRes.value.records.map((r) => r.event.type), ['user/message', 'assistant/message']);

  const spaRes = await forwardHostRpc({
    origin: 'http://127.0.0.1:3080',
    method: 'session.history',
    payload: { sessionId: 's1' },
    fetchImpl: fetchPage,
  });
  assert.equal(spaRes.ok, true);
  assert.equal('records' in spaRes.value, false, 'default spa mode preserves records -> events rewrite');
  assert.deepEqual(spaRes.value.events.map((r) => r.event.type), ['user/message', 'assistant/message']);

  assert.equal(CLOUD_SHARE_SESSION_READ_METHODS.has('host.session.page'), true);
  assert.equal(CLOUD_SHARE_SESSION_READ_METHODS.has('host.session.projections'), true);
  assert.equal(CLOUD_SHARE_SESSION_READ_METHODS.has('host.session.catalog'), true);
  assert.equal(CLOUD_SHARE_SESSION_RUN_METHODS.has('host.session.create'), true);
  assert.equal(CLOUD_SHARE_SESSION_RUN_METHODS.has('host.session.prompt'), true);
  assert.equal(CLOUD_SHARE_SESSION_RUN_METHODS.has('host.session.cancel'), true);

  assert.equal(DSH_BOTS_READ_METHODS.has('bots.upNext.list'), true);
  assert.equal(DSH_BOTS_READ_METHODS.has('bots.work.diff'), true);
  assert.equal(DSH_BOTS_READ_METHODS.has('bots.models'), true);
  assert.equal(DSH_BOTS_MUTATE_METHODS.has('bots.chats.seen'), true);
  assert.equal(DSH_BOTS_MUTATE_METHODS.has('bots.groups.stop'), true);
  assert.equal(isAllowedDshBotsReadMethod('bots.groups.send'), false);
  assert.equal(isAllowedDshBotsMutateMethod('bots.list'), false);

  for (const blocked of ['bots.delete', 'bots.settings.set', 'bots.settings.update', 'bots.connectors.update']) {
    assert.equal(DSH_BOTS_BLOCKED_METHODS.has(blocked), true);
    assert.equal(isAllowedDshBotsMethod(blocked), false);
    assert.equal(isAllowedDshBotsReadMethod(blocked), false);
    assert.equal(isAllowedDshBotsMutateMethod(blocked), false);
    await assert.rejects(
      () => forwardDshBotsRpc({ origin: 'http://127.0.0.1:3080', payload: { method: blocked, params: {} } }),
      /不允许转发/,
    );
  }
  await assert.rejects(
    () => forwardDshBotsRpc({
      origin: 'http://127.0.0.1:3080',
      payload: { method: 'bots.groups.send', params: {} },
      accessMode: 'read',
    }),
    /不允许转发/,
  );
});

test('fileUploads.upload preserves sanitizeUploadFileName semantics for double dots, whitespace, and control chars', () => {
  const validB64 = Buffer.from('hello world').toString('base64');

  // Double dots inside a normal filename and leading/trailing whitespace remain accepted.
  assert.deepEqual(hostRpcPayload('fileUploads.upload', {
    agentId: 'sess-1',
    data: validB64,
    name: 'report..v2.txt',
  }), {
    args: { agentId: 'sess-1', request: { data: validB64, name: 'report..v2.txt' } },
  });
  assert.deepEqual(hostRpcPayload('fileUploads.upload', {
    agentId: 'sess-1',
    data: validB64,
    name: '  notes.txt\n  ',
  }), {
    args: { agentId: 'sess-1', request: { data: validB64, name: 'notes.txt' } },
  });
  assert.deepEqual(hostRpcPayload('fileUploads.upload', {
    agentId: 'sess-1',
    data: validB64,
    name: '   ',
  }), {
    args: { agentId: 'sess-1', request: { data: validB64 } },
  });

  // Dot-only segments, path separators, oversize names, non-strings, and inner control chars are rejected.
  for (const badName of ['.', '..', 'dir/file.txt', 'dir\\file.txt', 'a'.repeat(256)]) {
    assert.throws(() => hostRpcPayload('fileUploads.upload', {
      agentId: 'sess-1',
      data: validB64,
      name: badName,
    }), /路径分隔符或超过 255 个字符/);
  }
  for (const ctrlName of ['bad\x07name.txt', 'bad\x7fname.txt', 'line1\nline2.txt']) {
    assert.throws(() => hostRpcPayload('fileUploads.upload', {
      agentId: 'sess-1',
      data: validB64,
      name: ctrlName,
    }), /非法字符/);
  }
  assert.throws(() => hostRpcPayload('fileUploads.upload', {
    agentId: 'sess-1',
    data: validB64,
    name: 42,
  }), /上传文件名格式无效/);
});

test('hostRpcPayload unwraps flat, request-wrapped, and args-wrapped session.prompt and session.history payloads cleanly', () => {
  // 1) Flat prompt with string text + permissionPreset maps text -> content and preserves permissionPreset.
  const flatPrompt = hostRpcPayload('session.prompt', {
    sessionId: 's_flat',
    clientRequestId: 'creq_flat_1',
    text: 'Run the unit tests',
    permissionPreset: 'workspace-write',
  });
  assert.equal(flatPrompt.args.request.sessionId, 's_flat');
  assert.equal(flatPrompt.args.request.requestId, 'creq_flat_1');
  assert.deepEqual(flatPrompt.args.request.content, [{ type: 'text', text: 'Run the unit tests' }]);
  assert.equal(flatPrompt.args.request.permissionPreset, 'workspace-write');

  // 2) Semi-wrapped { request: { ... } } unwraps cleanly for both session.prompt and session.history.
  const reqWrappedPrompt = hostRpcPayload('session.prompt', {
    request: {
      sessionId: 's_req',
      requestId: 'creq_req_1',
      content: [{ type: 'text', text: 'From request wrapper' }],
      permissionPreset: 'plan',
    },
  });
  assert.equal(reqWrappedPrompt.args.request.sessionId, 's_req');
  assert.equal(reqWrappedPrompt.args.request.requestId, 'creq_req_1');
  assert.deepEqual(reqWrappedPrompt.args.request.content, [{ type: 'text', text: 'From request wrapper' }]);
  assert.equal(reqWrappedPrompt.args.request.permissionPreset, 'plan');

  const reqWrappedHistory = hostRpcPayload('session.history', {
    request: {
      address: { kind: 'session', sessionId: 's_hist_1' },
      beforeSeq: 15,
      maxMessages: 30,
    },
  });
  assert.deepEqual(reqWrappedHistory, {
    args: {
      request: {
        address: { kind: 'session', sessionId: 's_hist_1' },
        beforeSeq: 15,
        maxMessages: 30,
      },
    },
  });

  // 3) Wrapped { args: { request: { address: { sessionId }, content, permissionPreset } } } stays intact via isWrappedArgsRecord.
  const argsWrappedPrompt = {
    args: {
      request: {
        address: { sessionId: 's_wrapped' },
        content: [{ type: 'text', text: 'Native Harness prompt' }],
        permissionPreset: 'workspace-write',
      },
    },
  };
  assert.deepEqual(hostRpcPayload('session.prompt', argsWrappedPrompt), argsWrappedPrompt);

  const argsWrappedHistory = {
    args: {
      request: {
        address: { kind: 'session', sessionId: 's_wrapped' },
        maxMessages: 40,
      },
    },
  };
  assert.deepEqual(hostRpcPayload('session.history', argsWrappedHistory), argsWrappedHistory);
});
