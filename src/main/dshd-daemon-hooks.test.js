'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('applyDaemonStdinLine stores a sanitized harness-cookie for host RPC', async () => {
  const { applyDaemonStdinLine, installDesktopRpcHooks } = await import('./dshd-daemon-hooks.mjs');
  assert.equal(applyDaemonStdinLine('harness-cookie dsh-browser-session=tok\r\nX: 1'), 'cookie');
  installDesktopRpcHooks();
  let seen = null;
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), headers: init.headers };
    return new Response(JSON.stringify({
      type: 'server-response',
      rpcId: JSON.parse(init.body).rpcId,
      result: { ok: true, value: { items: [] } },
    }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    applyDaemonStdinLine('harness-origin http://127.0.0.1:3080');
    const result = await globalThis.__dshdDesktopRpc.hostRpc({ method: 'session.list', payload: {} });
    assert.equal(result.ok, true);
    assert.equal(seen.headers.Cookie, 'dsh-browser-session=tok');
  } finally {
    applyDaemonStdinLine('harness-origin ');
    globalThis.fetch = prev;
  }
});

test('applyDaemonStdinLine stores the git tunnel token for gitRpc', async () => {
  const { applyDaemonStdinLine, installDesktopRpcHooks } = await import('./dshd-daemon-hooks.mjs');
  installDesktopRpcHooks();
  assert.equal(applyDaemonStdinLine('git-tunnel-token tok-git-1'), 'git-tunnel-token');
  process.env.DSHD_GIT_TUNNEL_URL = 'http://127.0.0.1:9';
  let seen = null;
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), headers: init.headers };
    return new Response(JSON.stringify({ ok: true, value: { branch: 'main' } }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const value = await globalThis.__dshdDesktopRpc.gitRpc({ action: 'git-status', cwd: '/repo', payload: {} });
    assert.deepEqual(value, { branch: 'main' });
    assert.equal(seen.url, 'http://127.0.0.1:9/git');
    assert.equal(seen.headers['x-dshd-git-token'], 'tok-git-1');
  } finally {
    delete process.env.DSHD_GIT_TUNNEL_URL;
    applyDaemonStdinLine('git-tunnel-token ');
    globalThis.fetch = prev;
  }
});

async function sharedMux(t) {
  const { applyDaemonStdinLine, installDesktopRpcHooks } = await import('./dshd-daemon-hooks.mjs');
  const previousSocket = globalThis.WebSocket;
  const sockets = [];
  class Socket {
    constructor() { this.listeners = new Map(); this.sent = []; this.readyState = 0; sockets.push(this); }
    addEventListener(name, listener) { this.listeners.set(name, [...(this.listeners.get(name) || []), listener]); }
    emit(name, event) { for (const listener of this.listeners.get(name) || []) listener(event); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.readyState = 3; this.emit('close', {}); }
    open() { this.readyState = 1; this.emit('open', {}); }
    item(value, endpoint = '$events') {
      const streamId = this.sent.find(frame => frame.endpoint === endpoint).streamId;
      this.emit('message', { data: JSON.stringify({ type: 'item', streamId, value }) });
    }
  }
  globalThis.WebSocket = Socket;
  const subscriptions = [];
  const subscribe = () => {
    const frames = [];
    subscriptions.push(globalThis.__dshdDesktopRpc.subscribeMux(frame => frames.push(frame)));
    return frames;
  };
  t.after(() => {
    for (const unsubscribe of subscriptions) unsubscribe();
    applyDaemonStdinLine('harness-origin ');
    globalThis.WebSocket = previousSocket;
  });
  applyDaemonStdinLine('harness-origin ');
  installDesktopRpcHooks();
  return { applyDaemonStdinLine, sockets, subscribe };
}

test('a later phone receives the current reading snapshot without resetting other subscribers', async (t) => {
  const { applyDaemonStdinLine, sockets, subscribe } = await sharedMux(t);
  applyDaemonStdinLine('harness-origin http://127.0.0.1:3080');
  const first = subscribe();
  const socket = sockets[0];
  socket.open();
  assert.deepEqual(subscribe(), [], 'wait for the host baseline');
  const status = frame => socket.item(frame, 'sessionStatus/follow');
  const before = { sessionId: 'a', completedTurn: 2, readTurn: 1, manualUnread: false };
  const after = { ...before, completedTurn: 3, readTurn: 3 };
  const manual = { ...before, sessionId: 'b', manualUnread: true };
  status({ type: 'baseline', items: [before, { ...before, sessionId: 'removed' }] });
  status({ type: 'changed', state: { ...after, readTurn: 2 } });
  status({ type: 'changed', state: after });
  status({ type: 'changed', state: before });
  status({ type: 'changed', state: manual });
  socket.item({ type: 'emit', event: 'api-session/removed', args: ['removed'] });
  const later = subscribe();
  assert.equal(sockets.length, 1);
  assert.equal(first.filter(frame => frame.envelope.payload.type === 'host/session-status-baseline').length, 1);
  assert.equal(later.length, 1);
  assert.deepEqual(later[0].envelope.payload, { type: 'host/session-status-baseline', items: [after, manual] });
  status({ type: 'baseline', items: [] });
  assert.deepEqual(subscribe()[0].envelope.payload.items, [], 'an empty snapshot replaces all prior records');
  status({ type: 'changed', state: manual });
  socket.close();
  assert.deepEqual(subscribe(), [], 'gateway disconnect invalidates the snapshot');
  applyDaemonStdinLine('harness-cookie replace=one');
  await Promise.resolve();
  const replacement = sockets.at(-1);
  replacement.open();
  replacement.item({ type: 'baseline', items: [after] }, 'sessionStatus/follow');
  assert.deepEqual(subscribe()[0].envelope.payload.items, [after]);
  applyDaemonStdinLine('harness-cookie replace=two');
  assert.deepEqual(subscribe(), [], 'another login cannot inherit reading state');
});

test('shared mux replays only current pending approvals to a later subscriber', async (t) => {
  const { applyDaemonStdinLine, sockets, subscribe } = await sharedMux(t);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true } }));
  };
  try {
    const initial = subscribe();
    applyDaemonStdinLine('harness-origin http://127.0.0.1:3080');
    await Promise.resolve();
    const socket = sockets[0];
    socket.open();
    socket.item({ type: 'ready', clientId: 'gateway-owner' });
    socket.item({ type: 'waterfall', event: 'approval/request', eventId: 'event-a', agentId: 'session-a', request: { requestId: 'approval-a', toolName: 'write' } });
    const later = subscribe();
    assert.equal(sockets.length, 1, 'later devices must share the existing stream');
    assert.deepEqual(later, initial, 'later device needs the pending approval and its Gateway reply identity');
    assert.deepEqual(JSON.parse(later[0].rpcId.slice('remote-event:'.length)), { clientId: 'gateway-owner', eventId: 'event-a' });
    socket.item({ type: 'cancel', eventId: 'event-a' });
    assert.equal(later.at(-1).envelope.payload.type, 'approval/resolved');
    assert.deepEqual(subscribe(), [], 'resolved approvals must not reappear');
    socket.item({ type: 'waterfall', event: 'approval/request', eventId: 'event-decided', agentId: 'session-a', request: { requestId: 'approval-decided' } });
    const decisionRpc = later.at(-1).rpcId;
    await globalThis.__dshdDesktopRpc.respond({ rpcId: decisionRpc, value: { outcome: 'allowed-once' } });
    assert.equal(later.at(-1).envelope.payload.type, 'approval/resolved', 'winning Gateway stream receives no cancel, so dispatch its completed decision locally');
    assert.deepEqual(subscribe(), [], 'a decision through the shared stream must remove the replay cache');
    socket.item({ type: 'waterfall', event: 'approval/request', eventId: 'event-b', agentId: 'session-a', request: { requestId: 'approval-b' } });
    socket.close();
    assert.deepEqual(subscribe(), [], 'closed Gateway owner identities must not be replayed');
    applyDaemonStdinLine('harness-cookie next-session=value');
    await Promise.resolve();
    const replacement = sockets.at(-1);
    replacement.open();
    replacement.item({ type: 'ready', clientId: 'next-owner' });
    replacement.item({ type: 'waterfall', event: 'approval/request', eventId: 'event-c', agentId: 'session-a', request: { requestId: 'approval-c' } });
    assert.equal(subscribe()[0].envelope.payload.approvalId, 'approval-c');
    replacement.item({
      type: 'waterfall',
      event: 'user-questions/request',
      eventId: 'event-q',
      agentId: 'session-a',
      request: {
        requestId: 'question-q',
        callId: 'call-q',
        questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }] }],
      },
    });
    const qSub = subscribe();
    const replayedQuestion = qSub.find((f) => f.envelope.payload.type === 'question/requested');
    assert.equal(replayedQuestion?.envelope.payload.requestId, 'question-q');
    assert.equal(replayedQuestion?.envelope.payload.callId, 'call-q');
    await globalThis.__dshdDesktopRpc.respond({
      rpcId: replayedQuestion.rpcId,
      value: { answers: [{ id: 'q1', selected: ['A'] }] },
    });
    const resolvedQ = qSub.at(-1).envelope.payload;
    assert.deepEqual(resolvedQ, { type: 'question/resolved', sessionId: 'session-a', requestId: 'question-q', callId: 'call-q' });
    assert.equal(subscribe().some((f) => f.envelope.payload.type === 'question/requested'), false, 'answered question must clear replay cache');
    applyDaemonStdinLine('harness-origin http://127.0.0.1:3081');
    await Promise.resolve();
    socket.item({ type: 'waterfall', event: 'approval/request', eventId: 'stale-event', agentId: 'session-old', request: { requestId: 'stale-approval' } });
    assert.deepEqual(subscribe(), [], 'new origins must not inherit approvals or late frames from the old stream');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('applyDaemonStdinLine skips mux when unsubscribed and coalesces origin+cookie updates', async () => {
  const { applyDaemonStdinLine, installDesktopRpcHooks } = await import('./dshd-daemon-hooks.mjs');
  const previousSocket = globalThis.WebSocket;
  const sockets = [];
  class Socket {
    constructor(url, opts) { this.url = url; this.opts = opts; this.listeners = new Map(); this.readyState = 0; sockets.push(this); }
    addEventListener(name, listener) { this.listeners.set(name, [...(this.listeners.get(name) || []), listener]); }
    send() {}
    close() { this.readyState = 3; for (const fn of this.listeners.get('close') || []) fn({}); }
  }
  globalThis.WebSocket = Socket;
  let unsubscribe = null;
  try {
    installDesktopRpcHooks();
    applyDaemonStdinLine('harness-origin http://127.0.0.1:3080');
    applyDaemonStdinLine('harness-cookie dsh-browser-session=first');
    await Promise.resolve();
    assert.equal(sockets.length, 0, 'zero subscribers must not open a permanent mux socket');
    unsubscribe = globalThis.__dshdDesktopRpc.subscribeMux(() => {});
    assert.equal(sockets.length, 1);
    applyDaemonStdinLine('harness-origin http://127.0.0.1:3082');
    applyDaemonStdinLine('harness-cookie dsh-browser-session=second');
    await Promise.resolve();
    assert.equal(sockets.length, 2, 'consecutive origin + cookie lines must coalesce into one reconnect');
    assert.equal(sockets[1].opts.headers.Cookie, 'dsh-browser-session=second');
  } finally {
    unsubscribe?.();
    applyDaemonStdinLine('harness-origin ');
    globalThis.WebSocket = previousSocket;
  }
});
