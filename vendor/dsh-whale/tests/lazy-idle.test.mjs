import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const req = createRequire(import.meta.url);
const testDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const harnessSchemastery = path.resolve(testDir, '../../../vendor/deepseek-harness/vendor/schemastery/lib/index.mjs');
const peerHookPath = path.resolve(testDir, '../../../scripts/lib/harness-peer-hook.cjs');
const fallbackSchemastery = path.resolve(testDir, '../../dsh-remote/node_modules/@deepseek-ai/schemastery/lib/index.mjs');
if (fs.existsSync(peerHookPath) && fs.existsSync(harnessSchemastery)) {
  req(peerHookPath);
} else if (fs.existsSync(fallbackSchemastery)) {
  const fallbackUrl = pathToFileURL(fallbackSchemastery).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/schemastery' && (context.parentURL || '').includes('/vendor/dsh-whale/')) {
        return { url: fallbackUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}

function withTrackedIntervals(fn) {
  const active = new Map();
  const origSet = globalThis.setInterval;
  const origClear = globalThis.clearInterval;
  globalThis.setInterval = (cb, ms, ...args) => {
    const handle = origSet(cb, ms, ...args);
    active.set(handle, ms);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    active.delete(handle);
    return origClear(handle);
  };
  return Promise.resolve()
    .then(() => fn(active))
    .finally(() => {
      for (const h of [...active.keys()]) origClear(h);
      globalThis.setInterval = origSet;
      globalThis.clearInterval = origClear;
    });
}

test('observe startPulse skips 30s idle interval when empty and stops timer when work finishes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-pulse-idle-'));
  const disposers = [];
  t.after(() => {
    for (const d of disposers.reverse()) d();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const observe = await import(`../lib/observe.js?idle=${Date.now()}`);
  const ctx = {
    on: () => () => {},
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
  };

  await withTrackedIntervals(async (active) => {
    observe.startPulse(ctx, { home: dir, wake: async () => ({ accepted: true }) });
    assert.equal(active.size, 0, 'empty watches and schedules must not start 30s interval');

    // Adding a watch arms the 30s interval; removing it stops the interval immediately.
    const addedWatch = observe.addWatch({ sessionId: 'sess-1', note: 'check', once: true });
    assert.equal(addedWatch.ok, true);
    assert.deepEqual([...active.values()], [30_000]);

    const removed = observe.removeWatch('sess-1');
    assert.equal(removed.ok, true);
    assert.equal(active.size, 0, 'clearing all watches must stop 30s interval');

    // Adding a one-shot schedule arms the 30s interval; completing it in tick() clears it.
    const sched = observe.addSchedule({ inMinutes: 1, text: 'ping once' });
    assert.equal(sched.ok, true);
    assert.deepEqual([...active.values()], [30_000]);

    await observe.tick(sched.schedule.nextRunAt);
    assert.equal(active.size, 0, 'completing last enabled schedule must stop 30s interval');
  });
});

test('sse-hub does not start heartbeat interval until a client connects and stops it on disconnect', async (t) => {
  const { createWhaleSseHub } = await import('../lib/sse-hub.js');
  const scope = { get: () => ({}) };
  const ctx = { on: () => () => {}, get: () => undefined };

  await withTrackedIntervals(async (active) => {
    const hub = createWhaleSseHub(ctx, scope);
    t.after(() => hub.close());
    assert.equal(active.size, 0, 'SSE hub with 0 clients must not run heartbeat interval');

    const closeHandlers = [];
    const req = { on: (ev, fn) => { if (ev === 'close') closeHandlers.push(fn); } };
    const res = {
      writableEnded: false,
      destroyed: false,
      writeHead() {},
      flushHeaders() {},
      write() {},
      end() { this.writableEnded = true; },
      on: (ev, fn) => { if (ev === 'close') closeHandlers.push(fn); },
    };

    hub.handleStream(req, res);
    assert.equal(hub.clientCount(), 1);
    assert.equal(active.size, 1, 'connected SSE client should arm heartbeat interval');

    closeHandlers[0]?.();
    assert.equal(hub.clientCount(), 0);
    assert.equal(active.size, 0, 'disconnecting last SSE client must clear heartbeat interval');
  });
});

test('mountBotsLazy keeps runtime.js and node:sqlite unloaded until /dsh-bots/* is accessed', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-bots-lazy-'));
  const loadedUrls = [];
  const hook = registerHooks({
    load(url, context, nextLoad) {
      loadedUrls.push(url);
      return nextLoad(url, context);
    },
  });
  const disposers = [];
  t.after(() => {
    hook.deregister();
    for (const d of disposers.reverse()) d();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const { hasPreExistingLegacyWhaleData } = await import(`../lib/bots/legacy-check.js?lazy=${Date.now()}`);
  assert.equal(hasPreExistingLegacyWhaleData(home), false);

  const { mountBotsLazy } = await import(`../lib/bots/host-mount.js?lazy=${Date.now()}`);
  const routes = [];
  const effects = [];
  const ctx = {
    on: () => () => {},
    systemPrompt: { section() {} },
    webServer: { register: (r) => { routes.push(r); return () => {}; } },
    agentPresets: { register: async () => () => {} },
    tools: { guard: () => () => {} },
    skills: { registerProvider: () => () => {} },
    inject: (_deps, fn) => {
      const dispose = fn(ctx);
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    effect: (fn) => {
      const res = fn();
      effects.push(Promise.resolve(res).then((d) => {
        if (typeof d === 'function') disposers.push(d);
      }));
    },
  };

  const handle = mountBotsLazy(ctx, { home, allowLegacyMigration: false });
  await Promise.all(effects);
  assert.equal(handle.instance, null);
  assert.equal(fs.existsSync(path.join(home, 'data', 'bots', 'bots.db')), false);
  assert.equal(loadedUrls.some((u) => u.includes('/bots/runtime.js') || u === 'node:sqlite'), false);

  // Accessing `/dsh-bots/*` dynamically loads runtime.js on demand.
  const botsRoute = routes.find((r) => r.path === '/dsh-bots');
  assert.ok(botsRoute);
  let status = 0;
  let body = '';
  await botsRoute.handler(
    {
      method: 'POST',
      url: new URL('http://127.0.0.1/dsh-bots/rpc'),
      headers: { 'content-type': 'application/json' },
      [Symbol.asyncIterator]: async function* () {
        yield Buffer.from(JSON.stringify({ method: 'bots.list', params: {} }));
      },
    },
    {
      writeHead(code) { status = code; },
      end(chunk) { body = String(chunk ?? ''); },
    },
    { principal: { kind: 'owner' } },
  );
  assert.equal(status, 200);
  const parsed = JSON.parse(body);
  assert.equal(parsed.ok, true);
  assert.ok(Array.isArray(parsed.result?.bots));
  assert.equal(loadedUrls.some((u) => u.includes('/bots/runtime.js')), true);
});

test('dsh-whale lib/index.js apply starts 0 timers and skips heavy optional modules on clean home', async (t) => {
  const prevHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-entry-lazy-'));
  process.env.DSH_HOME = home;
  const loadedUrls = [];
  const hook = registerHooks({
    load(url, context, nextLoad) {
      loadedUrls.push(url);
      return nextLoad(url, context);
    },
  });
  const disposers = [];
  t.after(() => {
    hook.deregister();
    for (const d of disposers.reverse()) d();
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  await withTrackedIntervals(async (active) => {
    const routes = [];
    const effects = [];
    const ctx = {
      on: () => () => {},
      settings: { describe: () => [] },
      systemPrompt: { section() {} },
      connection: {},
      webServer: { register: (r) => { routes.push(r); return () => {}; } },
      agentPresets: { register: async () => () => {} },
      sessionController: {},
      tools: { guard: () => () => {} },
      skills: { registerProvider: () => () => {} },
      inject: (deps, fn) => {
        if (deps.includes('storageDomain') || deps.includes('schedule')) return;
        const d = fn(ctx);
        if (typeof d === 'function') disposers.push(d);
      },
      effect: (fn) => {
        const res = fn();
        effects.push(Promise.resolve(res).then((d) => {
          if (typeof d === 'function') disposers.push(d);
        }));
      },
    };

    const mod = await import(`../lib/index.js?entry=${Date.now()}`);
    mod.apply(ctx);
    await Promise.all(effects);

    assert.equal(active.size, 0, 'clean dsh-whale boot must leave 0 active intervals');
    for (const heavy of [
      '/bots/runtime.js',
      '/bots/legacy-migration.js',
      '/bots/db.js',
      'node:sqlite',
      '/side-qa.js',
      '/schedule-migration.js',
      '/todo-service.js',
      '/task-service.js',
      '/dsh-llm/',
    ]) {
      assert.equal(
        loadedUrls.some((u) => u.includes(heavy)),
        false,
        `expected ${heavy} not to be loaded on clean host startup`,
      );
    }
    assert.ok(routes.some((r) => r.path === '/dsh-whale'));
    assert.ok(routes.some((r) => r.path === '/dsh-bots'));
  });
});
