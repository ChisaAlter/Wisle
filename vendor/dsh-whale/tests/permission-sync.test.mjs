import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  applySessionPermissionPreset,
  installAgentPermissionSync,
  resolveEffectiveBotPermission,
  resolveHarnessPermissionPreset,
  syncBotSessionsPermissionMode,
  syncHomeChatPresentation,
} from '../lib/bots/permission-sync.js';
import { getOrCreateBotAgentLifecycleGate } from '../lib/bots/agent-lifecycle-gate.js';
import { openBotsDatabase } from '../lib/bots/db.js';
import { mountBotsLazy } from '../lib/bots/host-mount.js';
import { BOT_PRESET_ID } from '../lib/preset.js';
import { botsRootDir } from '../lib/bots/fs-home.js';

function makePermissionCtx({
  names = ['read-only', 'workspace-write', 'auto', 'danger-full-access'],
  defaultPreset = 'workspace-write',
  sessions = new Map(),
  onSet = () => {},
  onSetPreset = null,
} = {}) {
  const listeners = new Map();
  const warnings = [];
  const service = {
    names,
    defaultPreset,
    set: (session, preset) => onSet(session, preset),
    ...(onSetPreset ? { setPreset: onSetPreset } : {}),
  };
  const ctx = {
    get(key) {
      if (key === 'permissionPresets') return service;
      if (key === 'sessions') return sessions;
      return null;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, payload) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    logger: { warn: (msg) => warnings.push(msg) },
  };
  return { ctx, warnings, listenerCount: (ev) => listeners.get(ev)?.size ?? 0 };
}

test('resolveHarnessPermissionPreset and resolveEffectiveBotPermission map explicit and default modes', () => {
  const { ctx } = makePermissionCtx({ defaultPreset: 'auto' });

  assert.equal(resolveHarnessPermissionPreset('read-only', ctx), 'read-only');
  assert.equal(resolveHarnessPermissionPreset('workspace-write', ctx), 'workspace-write');
  assert.equal(resolveHarnessPermissionPreset('auto-review', ctx), 'auto');
  assert.equal(resolveHarnessPermissionPreset('full-access', ctx), 'danger-full-access');
  assert.equal(resolveHarnessPermissionPreset('', ctx), null);
  assert.equal(resolveHarnessPermissionPreset('', ctx, { fallbackDefault: true }), 'auto');
  assert.equal(resolveHarnessPermissionPreset('', null, { fallbackDefault: true }), 'workspace-write');

  // Explicit bot mode
  assert.deepEqual(resolveEffectiveBotPermission({ permissionMode: 'full-access' }, ctx), {
    mode: 'full-access',
    isDefault: false,
    harnessPreset: 'danger-full-access',
    sourceLabel: 'bot (full-access)',
  });

  // Unset bot mode inherits host defaultPreset and maps auto -> auto-review
  assert.deepEqual(resolveEffectiveBotPermission({ permissionMode: null }, ctx), {
    mode: 'auto-review',
    isDefault: true,
    harnessPreset: 'auto',
    sourceLabel: 'Harness default (auto)',
  });
});

test('syncBotSessionsPermissionMode updates Home Chat and open side chats while skipping look-around and isolating errors', () => {
  const applied = [];
  const sessions = new Map([
    ['home-1', { id: 'home-1' }],
    ['side-1', { id: 'side-1' }],
    ['look-1', { id: 'look-1' }],
    ['broken-1', { id: 'broken-1' }],
  ]);
  const { ctx, warnings } = makePermissionCtx({
    sessions,
    onSet: (session, preset) => {
      if (session.id === 'broken-1') throw new Error('preset_rejected');
      applied.push({ id: session.id, preset });
    },
  });

  const botsStore = {
    getBot: (id) => (id === 'bot-1' ? { id: 'bot-1', chatSessionId: 'home-1' } : null),
    listChats: () => [
      { sessionId: 'home-1', kind: 'home' },
      { sessionId: 'side-1', kind: 'side' },
      { sessionId: 'look-1', kind: 'look-around' },
      { sessionId: 'broken-1', kind: 'side' },
      { sessionId: 'offline-1', kind: 'side' },
    ],
  };

  // Unknown bot returns empty update
  assert.deepEqual(
    syncBotSessionsPermissionMode({ ctx, botsStore, botId: 'missing', mode: 'full-access' }),
    { botId: 'missing', mode: null, preset: null, updatedSessionIds: [] },
  );

  const res = syncBotSessionsPermissionMode({ ctx, botsStore, botId: 'bot-1', mode: 'full-access' });
  assert.equal(res.preset, 'danger-full-access');
  assert.deepEqual(res.updatedSessionIds.sort(), ['home-1', 'side-1']);
  assert.deepEqual(applied, [
    { id: 'home-1', preset: 'danger-full-access' },
    { id: 'side-1', preset: 'danger-full-access' },
  ]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /preset_rejected/);

  // Deferred when session is not live and only setPreset exists
  const setPresetCalls = [];
  const { ctx: presetOnlyCtx } = makePermissionCtx({
    sessions: new Map(),
    onSetPreset: (args) => setPresetCalls.push(args),
  });
  const deferred = applySessionPermissionPreset({
    ctx: presetOnlyCtx,
    sessionId: 'not-live',
    mode: 'read-only',
  });
  assert.equal(deferred.applied, false);
  assert.equal(deferred.deferred, true);
  assert.equal(setPresetCalls.length, 0);
});

test('installAgentPermissionSync pins look-around agents to read-only, resolves by cwd/lazy runtime, and cleans up', async () => {
  const applied = [];
  const { ctx, listenerCount } = makePermissionCtx({
    defaultPreset: 'workspace-write',
    onSet: (session, preset) => applied.push({ id: session.id, preset }),
  });

  const dshHome = '/tmp/fake-dsh-home';
  const botFolder = 'alpha-bot';
  const botsStore = {
    getChat: (sid) => {
      if (sid === 'look-sess') return { sessionId: 'look-sess', botId: 'bot-1', kind: 'look-around' };
      if (sid === 'side-sess') return { sessionId: 'side-sess', botId: 'bot-1', kind: 'side' };
      return null;
    },
    getBot: (id) => {
      if (id === 'bot-1') return { id: 'bot-1', folder: botFolder, chatSessionId: 'home-1', permissionMode: 'full-access' };
      if (id === 'bot-2') return { id: 'bot-2', folder: 'beta-bot', chatSessionId: 'home-2', permissionMode: null };
      return null;
    },
    listBots: () => [
      { id: 'bot-1', folder: botFolder, chatSessionId: 'home-1', permissionMode: 'full-access' },
      { id: 'bot-2', folder: 'beta-bot', chatSessionId: 'home-2', permissionMode: null },
    ],
  };

  // No-op when ctx.on is unavailable
  assert.equal(typeof installAgentPermissionSync({ ctx: null }), 'function');

  const runtimeHints = [];
  const dispose = installAgentPermissionSync({
    ctx,
    getRuntime: (hint) => {
      runtimeHints.push(hint);
      return { botsStore, dshHome };
    },
  });
  assert.equal(listenerCount('agent/created'), 1);

  // 1. Look-around chat is pinned to read-only even though bot has full-access
  ctx.emit('agent/created', {
    agent: { id: 'look-sess', session: { id: 'look-sess', header: { agentPreset: BOT_PRESET_ID } } },
  });
  // 2. Regular side chat gets bot's full-access -> danger-full-access
  ctx.emit('agent/created', {
    agent: { id: 'side-sess', session: { id: 'side-sess', header: { agentPreset: BOT_PRESET_ID } } },
  });
  // 3. Cold-restored session matched by BOT_PRESET_ID + cwd with null permissionMode restores defaultPreset
  ctx.emit('agent/created', {
    agent: {
      id: 'cold-beta',
      session: {
        id: 'cold-beta',
        header: {
          agentPreset: BOT_PRESET_ID,
          cwd: path.join(botsRootDir(dshHome), 'beta-bot'),
        },
      },
    },
  });
  // 4. Unrelated session is ignored
  ctx.emit('agent/created', {
    agent: { id: 'other-sess', session: { id: 'other-sess', header: { agentPreset: 'standard', cwd: '/tmp/elsewhere' } } },
  });

  assert.deepEqual(applied, [
    { id: 'look-sess', preset: 'read-only' },
    { id: 'side-sess', preset: 'danger-full-access' },
    { id: 'cold-beta', preset: 'workspace-write' },
  ]);
  assert.equal(runtimeHints.length, 3);
  assert.equal(runtimeHints[0].forceForBotPreset, true);
  assert.equal(runtimeHints[1].forceForBotPreset, true);
  assert.equal(runtimeHints[2].forceForBotPreset, true);

  dispose();
  assert.equal(listenerCount('agent/created'), 0);

  // syncHomeChatPresentation happy and error paths
  assert.equal(await syncHomeChatPresentation({
    controller: { setPresentation: async () => {} },
    sessionId: 'home-1',
    owner: 'bot-home',
    title: 'Renamed',
  }), true);
  assert.equal(await syncHomeChatPresentation({
    controller: { setPresentation: async () => { throw new Error('boom'); } },
    sessionId: 'home-1',
    owner: 'bot-home',
    title: 'Renamed',
  }), false);
});

test('BotAgentLifecycleGate hydrates legacy non-BOT_PRESET_ID bot sessions once and returns to O(1) short-circuit', async (t) => {
  // 1. Without pending hydrator, non-preset sessions short-circuit in O(1) with 0 runtime lookups
  {
    const applied = [];
    const { ctx, listenerCount } = makePermissionCtx({
      defaultPreset: 'workspace-write',
      onSet: (session, preset) => applied.push({ id: session.id, preset }),
    });
    let getRuntimeCalls = 0;
    const dispose = installAgentPermissionSync({
      ctx,
      getRuntime: () => {
        getRuntimeCalls += 1;
        return null;
      },
    });
    t.after(dispose);
    assert.equal(listenerCount('agent/created'), 1);

    ctx.emit('agent/created', {
      agent: { id: 'plain-1', session: { id: 'plain-1', header: { agentPreset: 'standard' } } },
    });
    ctx.emit('agent/created', {
      agent: { id: 'plain-2', session: { id: 'plain-2', header: {} } },
    });
    assert.equal(getRuntimeCalls, 0);
    assert.deepEqual(applied, []);
  }

  // 2. With pending store hydrator (sync), legacy non-preset bot session triggers permission-sync and stale-inbox-pruner,
  //    then clears pending marker for pure O(1) on subsequent non-bot sessions
  {
    const applied = [];
    const pruned = [];
    const { ctx, listenerCount } = makePermissionCtx({
      defaultPreset: 'workspace-write',
      onSet: (session, preset) => applied.push({ id: session.id, preset }),
    });
    const legacyStore = {
      getChat: (sid) => (sid === 'legacy-side' ? { sessionId: 'legacy-side', botId: 'bot-legacy', kind: 'side' } : null),
      getBot: (id) => (id === 'bot-legacy' ? { id: 'bot-legacy', folder: 'legacy', chatSessionId: 'legacy-home', permissionMode: 'full-access' } : null),
      listBots: () => [{ id: 'bot-legacy', folder: 'legacy', chatSessionId: 'legacy-home', permissionMode: 'full-access' }],
      listChats: () => [{ sessionId: 'legacy-side', botId: 'bot-legacy', kind: 'side' }],
    };

    let hydratorCalls = 0;
    let runtimeCalls = 0;
    const gate = getOrCreateBotAgentLifecycleGate(ctx);
    const offPerm = installAgentPermissionSync({
      ctx,
      getRuntime: () => {
        runtimeCalls += 1;
        return { botsStore: legacyStore, dshHome: '/tmp/legacy-home' };
      },
    });
    const offPrune = gate.registerHandler('stale-inbox-pruner', ({ sid }) => pruned.push(sid));
    t.after(() => {
      offPrune();
      offPerm();
    });
    assert.equal(listenerCount('agent/created'), 1, 'gate must keep a single global agent/created listener');

    gate.setPendingStoreHydrator(() => {
      hydratorCalls += 1;
      return { botsStore: legacyStore };
    });

    // Legacy bot session without BOT_PRESET_ID must NOT be missed
    ctx.emit('agent/created', {
      agent: { id: 'legacy-home', session: { id: 'legacy-home', header: {} } },
    });
    assert.equal(hydratorCalls, 1);
    assert.equal(runtimeCalls, 1);
    assert.deepEqual(applied, [{ id: 'legacy-home', preset: 'danger-full-access' }]);
    assert.deepEqual(pruned, ['legacy-home']);

    // Subsequent unrelated session stays O(1): 0 hydrator calls, 0 runtime calls
    ctx.emit('agent/created', {
      agent: { id: 'ordinary-user', session: { id: 'ordinary-user', header: { agentPreset: 'standard' } } },
    });
    assert.equal(hydratorCalls, 1);
    assert.equal(runtimeCalls, 1);
    assert.deepEqual(applied, [{ id: 'legacy-home', preset: 'danger-full-access' }]);
    assert.deepEqual(pruned, ['legacy-home']);

    // Setting a new hydrator after store is already bound is ignored
    gate.setPendingStoreHydrator(() => {
      hydratorCalls += 99;
      return null;
    });
    ctx.emit('agent/created', {
      agent: { id: 'ordinary-user-2', session: { id: 'ordinary-user-2', header: {} } },
    });
    assert.equal(hydratorCalls, 1);
  }

  // 3. Async pending hydrator queues legacy session until resolved and rejects non-bot sessions
  {
    const applied = [];
    const { ctx } = makePermissionCtx({
      defaultPreset: 'workspace-write',
      onSet: (session, preset) => applied.push({ id: session.id, preset }),
    });
    const asyncStore = {
      getChat: () => null,
      getBot: (id) => (id === 'bot-async' ? { id: 'bot-async', folder: 'async-bot', chatSessionId: 'async-legacy-home', permissionMode: 'read-only' } : null),
      listBots: () => [{ id: 'bot-async', folder: 'async-bot', chatSessionId: 'async-legacy-home', permissionMode: 'read-only' }],
      listChats: () => [],
    };
    const gate = getOrCreateBotAgentLifecycleGate(ctx);
    const offPerm = installAgentPermissionSync({
      ctx,
      getRuntime: () => ({ botsStore: asyncStore, dshHome: '/tmp/async-home' }),
    });
    t.after(offPerm);

    let resolveHydration;
    gate.setPendingStoreHydrator(() => new Promise((resolve) => {
      resolveHydration = resolve;
    }));

    ctx.emit('agent/created', {
      agent: { id: 'async-legacy-home', session: { id: 'async-legacy-home', header: {} } },
    });
    ctx.emit('agent/created', {
      agent: { id: 'non-bot-during-load', session: { id: 'non-bot-during-load', header: {} } },
    });
    assert.deepEqual(applied, []);

    resolveHydration({ botsStore: asyncStore });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(applied, [{ id: 'async-legacy-home', preset: 'read-only' }]);
  }
});

test('mountBotsLazy keeps zero-cost O(1) path without bots.db and hydrates legacy non-preset bot session when bots.db exists', async (t) => {
  const disposers = [];
  t.after(() => {
    for (const d of disposers.reverse()) d();
  });

  const makeHostCtx = ({ onSet }) => {
    const { ctx, listenerCount } = makePermissionCtx({ defaultPreset: 'workspace-write', onSet });
    const hostCtx = {
      ...ctx,
      systemPrompt: { section() {} },
      webServer: { register: () => () => {} },
      agentPresets: { register: async () => () => {} },
      tools: { guard: () => () => {}, register: () => () => {} },
      skills: { registerProvider: () => () => {} },
      provide() {},
      inject: (_deps, fn) => {
        const d = fn(hostCtx);
        if (typeof d === 'function') disposers.push(d);
      },
      effect: (fn) => {
        const res = fn();
        if (typeof res === 'function') disposers.push(res);
      },
    };
    return { ctx: hostCtx, listenerCount };
  };

  // A. Clean home without bots.db: 0 fs.existsSync on agent/created and runtime stays unloaded
  const cleanHome = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-gate-clean-'));
  t.after(() => fs.rmSync(cleanHome, { recursive: true, force: true }));
  const cleanApplied = [];
  const { ctx: cleanCtx, listenerCount: cleanListeners } = makeHostCtx({
    onSet: (session, preset) => cleanApplied.push({ id: session.id, preset }),
  });
  const cleanMount = mountBotsLazy(cleanCtx, { home: cleanHome, allowLegacyMigration: false });
  t.after(() => cleanMount.close());
  assert.equal(cleanListeners('agent/created'), 1);

  const origExistsSync = fs.existsSync;
  let existsSyncCallsDuringEvent = 0;
  fs.existsSync = (...args) => {
    existsSyncCallsDuringEvent += 1;
    return origExistsSync(...args);
  };
  try {
    cleanCtx.emit('agent/created', {
      agent: { id: 'clean-non-bot', session: { id: 'clean-non-bot', header: { agentPreset: 'standard' } } },
    });
  } finally {
    fs.existsSync = origExistsSync;
  }
  assert.equal(existsSyncCallsDuringEvent, 0, 'non-Bot agent/created without bots.db must perform 0 fs.existsSync calls');
  assert.equal(cleanMount.instance, null);
  assert.deepEqual(cleanApplied, []);

  // B. Pre-existing bots.db: cold-started legacy Bot session without BOT_PRESET_ID still receives permission-sync
  const legacyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-gate-legacy-'));
  t.after(() => fs.rmSync(legacyHome, { recursive: true, force: true }));
  const seedDb = openBotsDatabase({ dshHome: legacyHome });
  seedDb.bots.insertBot({
    id: 'bot-seed-1',
    folder: 'seed-bot',
    name: 'SeedBot',
    chatSessionId: 'legacy-db-session',
    permissionMode: 'read-only',
  });
  seedDb.close();

  const legacyApplied = [];
  const { ctx: legacyCtx, listenerCount: legacyListeners } = makeHostCtx({
    onSet: (session, preset) => legacyApplied.push({ id: session.id, preset }),
  });
  const legacyMount = mountBotsLazy(legacyCtx, { home: legacyHome, allowLegacyMigration: false });
  t.after(() => legacyMount.close());
  assert.equal(legacyListeners('agent/created'), 1);

  legacyCtx.emit('agent/created', {
    agent: { id: 'legacy-db-session', session: { id: 'legacy-db-session', header: {} } },
  });

  // Allow initial lazy import of runtime.js to finish if it was still in flight when agent/created fired
  for (let i = 0; i < 40 && legacyApplied.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.deepEqual(legacyApplied, [{ id: 'legacy-db-session', preset: 'read-only' }]);
  assert.ok(legacyMount.instance !== null);

  // C. Fresh mount with BOT_PRESET_ID emitted synchronously before runtime hooks attach still replays permission-sync
  const presetHome = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-gate-preset-'));
  t.after(() => fs.rmSync(presetHome, { recursive: true, force: true }));
  const presetSeedDb = openBotsDatabase({ dshHome: presetHome });
  presetSeedDb.bots.insertBot({
    id: 'bot-seed-preset',
    folder: 'preset-bot',
    name: 'PresetBot',
    chatSessionId: 'cold-preset-db-session',
    permissionMode: 'full-access',
  });
  presetSeedDb.close();

  const presetApplied = [];
  const { ctx: presetCtx } = makeHostCtx({
    onSet: (session, preset) => presetApplied.push({ id: session.id, preset }),
  });
  const presetMount = mountBotsLazy(presetCtx, { home: presetHome, allowLegacyMigration: false });
  t.after(() => presetMount.close());

  presetCtx.emit('agent/created', {
    agent: { id: 'cold-preset-db-session', session: { id: 'cold-preset-db-session', header: { agentPreset: BOT_PRESET_ID } } },
  });
  for (let i = 0; i < 40 && presetApplied.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.deepEqual(presetApplied, [{ id: 'cold-preset-db-session', preset: 'danger-full-access' }]);
});

test('BotAgentLifecycleGate replays cold-start isBotPreset events on markRuntimeHooksReady and drops async hydration after dispose', async (t) => {
  // 1. isBotPreset === true arrives while runtimeHooksPending is true -> markRuntimeHooksReady replays to newly registered permission-sync
  //    without re-invoking host-mount:lazy-load
  {
    const applied = [];
    const { ctx, listenerCount } = makePermissionCtx({
      defaultPreset: 'workspace-write',
      onSet: (session, preset) => applied.push({ id: session.id, preset }),
    });
    const botStore = {
      getChat: () => null,
      getBot: (id) => (id === 'bot-cold-preset' ? { id: 'bot-cold-preset', folder: 'cold-preset', chatSessionId: 'cold-preset-sess', permissionMode: 'full-access' } : null),
      listBots: () => [{ id: 'bot-cold-preset', folder: 'cold-preset', chatSessionId: 'cold-preset-sess', permissionMode: 'full-access' }],
      listChats: () => [],
    };
    const gate = getOrCreateBotAgentLifecycleGate(ctx);
    let lazyLoadCalls = 0;
    gate.setRuntimeHooksPending(true);
    const offLazy = gate.registerHandler('host-mount:lazy-load', () => {
      lazyLoadCalls += 1;
    });
    t.after(() => {
      gate.setRuntimeHooksPending(false);
      offLazy();
    });

    ctx.emit('agent/created', {
      agent: { id: 'cold-preset-sess', session: { id: 'cold-preset-sess', header: { agentPreset: BOT_PRESET_ID } } },
    });
    assert.equal(lazyLoadCalls, 1);
    assert.deepEqual(applied, []);

    const offPerm = installAgentPermissionSync({
      ctx,
      getRuntime: () => ({ botsStore: botStore, dshHome: '/tmp/cold-preset-home' }),
    });
    t.after(offPerm);
    assert.equal(listenerCount('agent/created'), 1);

    gate.markRuntimeHooksReady();
    assert.equal(lazyLoadCalls, 1, 'already-executed host-mount:lazy-load must not be re-invoked on replay');
    assert.deepEqual(applied, [{ id: 'cold-preset-sess', preset: 'danger-full-access' }]);
  }

  // 2. Async hydrator resolving after dispose() must leave 0 eventBus subscriptions
  {
    const { ctx } = makePermissionCtx({ defaultPreset: 'workspace-write' });
    const gate = getOrCreateBotAgentLifecycleGate(ctx);
    const offPerm = installAgentPermissionSync({ ctx, getRuntime: () => null });

    let resolveHydration;
    gate.setPendingStoreHydrator(() => new Promise((resolve) => {
      resolveHydration = resolve;
    }));

    ctx.emit('agent/created', {
      agent: { id: 'async-disposed-sess', session: { id: 'async-disposed-sess', header: {} } },
    });
    // Dispose before async hydrator resolves
    offPerm();

    let subscribeCalls = 0;
    const subscribers = new Set();
    const fakeEventBus = {
      subscribe(fn) {
        subscribeCalls += 1;
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
    };
    const fakeStore = {
      listBots: () => [{ id: 'bot-late', folder: 'late', chatSessionId: 'async-disposed-sess', permissionMode: 'read-only' }],
      listChats: () => [],
    };
    resolveHydration({ botsStore: fakeStore, eventBus: fakeEventBus });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(subscribeCalls, 0);
    assert.equal(subscribers.size, 0);
  }
});
