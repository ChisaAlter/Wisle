import assert from 'node:assert/strict';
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
