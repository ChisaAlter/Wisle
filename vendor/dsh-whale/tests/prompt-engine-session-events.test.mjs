import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BOTS_SCHEMA_VERSION,
  createBotsStore,
  openBotsDatabase,
  withTransaction,
} from '../lib/bots/db.js';
import {
  FIRST_RUN_RULES,
  installBotPromptAndTurnHooks,
  resolveBotForSession,
} from '../lib/bots/prompt-engine.js';
import { BOT_CREATED_KICKOFF } from '../src/shared/index.js';
import { readPromptSnapshots } from '../lib/bots/fs-home.js';

/**
 * Create a temporary workspace directory and clean it up after `fn` finishes.
 * @template T
 * @param {string} prefix
 * @param {(ctx: { root: string, registerClose: (closer: () => void) => void }) => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
async function withTempWorkspace(prefix, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-whale-${prefix}-`));
  /** @type {Array<() => void>} */
  const closers = [];
  const registerClose = (closer) => closers.push(closer);
  try {
    return await fn({ root, registerClose });
  } finally {
    for (let i = closers.length - 1; i >= 0; i -= 1) {
      try {
        closers[i]();
      } catch {
        // Best-effort resource close before temp cleanup.
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function createEventCtx() {
  /** @type {Array<(session: any, event: any) => void>} */
  const listeners = [];
  return {
    on(eventName, handler) {
      if (eventName === 'session/event') listeners.push(handler);
      return () => {
        const idx = listeners.indexOf(handler);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    emitSessionEvent(session, event) {
      for (const listener of [...listeners]) {
        listener(session, event);
      }
    },
  };
}

test('dispatchSessionEvent pre-filters ignored events before runtime and bot lookup', async () => {
  await withTempWorkspace('prefilter', async ({ root, registerClose }) => {
    const handle = openBotsDatabase({ dshHome: root });
    registerClose(() => handle.close());

    handle.bots.insertBot({
      id: 'bot-1',
      folder: 'alpha',
      name: 'Alpha',
      chatSessionId: 'home-sess-1',
    }, 100);

    let runtimeCalls = 0;
    let listBotsCalls = 0;
    let getByChatCalls = 0;
    const origListBots = handle.bots.listBots;
    const origGetByChat = handle.bots.getBotByChatSessionId;

    const runtime = {
      dshHome: root,
      botsStore: {
        ...handle.bots,
        listBots() {
          listBotsCalls += 1;
          return origListBots();
        },
        getBotByChatSessionId(sessionId) {
          getByChatCalls += 1;
          return origGetByChat(sessionId);
        },
      },
      memoryService: {},
      workStore: null,
      eventBus: null,
    };

    const ctx = createEventCtx();
    const dispose = installBotPromptAndTurnHooks(ctx, () => {
      runtimeCalls += 1;
      return runtime;
    });
    registerClose(() => dispose());

    const nonBotSession = { id: 'regular-session-1', header: {} };
    const botHomeSession = { id: 'home-sess-1', header: {} };

    const ignoredEvents = [
      { type: 'assistant/chunk', data: { delta: 'Hello' } },
      { type: 'thinking/chunk', data: { delta: 'Hmm' } },
      { type: 'session/updated', data: {} },
      { type: 'tool/progress', data: {} },
      { type: 'tool/start', data: { name: '   ' } },
      { type: 'tool/result', data: { toolName: '' } },
      {},
      null,
      undefined,
    ];

    for (const event of ignoredEvents) {
      ctx.emitSessionEvent(nonBotSession, event);
      ctx.emitSessionEvent(botHomeSession, event);
    }

    assert.equal(runtimeCalls, 0, 'ignored events must not resolve runtime');
    assert.equal(listBotsCalls, 0, 'ignored events must not scan bots table');
    assert.equal(getByChatCalls, 0, 'ignored events must not query chatSessionId index');
  });
});

test('dispatchSessionEvent handles turn lifecycle and tool/* events using indexed lookup', async () => {
  await withTempWorkspace('handled-events', async ({ root, registerClose }) => {
    const handle = openBotsDatabase({ dshHome: root });
    registerClose(() => handle.close());

    handle.bots.insertBot({
      id: 'bot-1',
      folder: 'alpha',
      name: 'Alpha',
      chatSessionId: 'home-sess-1',
      firstRun: true,
    }, 100);

    let listBotsCalls = 0;
    const emittedBusEvents = [];

    const origListBots = handle.bots.listBots;
    const runtime = {
      dshHome: root,
      botsStore: {
        ...handle.bots,
        listBots() {
          listBotsCalls += 1;
          return origListBots();
        },
      },
      memoryService: {},
      workStore: null,
      eventBus: {
        emit(evt) {
          emittedBusEvents.push(evt);
        },
      },
    };

    const ctx = createEventCtx();
    const dispose = installBotPromptAndTurnHooks(ctx, () => runtime);
    registerClose(() => dispose());

    const homeSession = { id: 'home-sess-1', header: {} };
    const nonBotSession = { id: 'non-bot-session', header: {} };

    ctx.emitSessionEvent(homeSession, { type: 'turn/start', data: {} });
    ctx.emitSessionEvent(homeSession, {
      type: 'user/message',
      data: { content: 'Please check the status', source: { kind: 'user' } },
    });
    ctx.emitSessionEvent(homeSession, { type: 'assistant/chunk', data: { delta: 'Checking...' } });
    ctx.emitSessionEvent(homeSession, { type: 'tool/start', data: { name: 'read_file' } });
    ctx.emitSessionEvent(homeSession, { type: 'tool/call', data: { toolName: 'grep_search' } });
    ctx.emitSessionEvent(homeSession, { type: 'tool/result', data: { tool: 'run_tests' } });
    ctx.emitSessionEvent(homeSession, { type: 'assistant/message', data: { content: 'All green.' } });
    ctx.emitSessionEvent(homeSession, { type: 'turn/end', data: { reason: { kind: 'completed' } } });

    // Non-bot handled event should also miss via indexed lookup without scanning listBots().
    ctx.emitSessionEvent(nonBotSession, { type: 'turn/start', data: {} });
    ctx.emitSessionEvent(nonBotSession, { type: 'turn/end', data: {} });

    assert.equal(listBotsCalls, 0, 'handled events must use getBotByChatSessionId instead of listBots()');
    assert.equal(handle.bots.getBot('bot-1')?.firstRun, false, 'home chat completion should clear firstRun');
    assert.ok(emittedBusEvents.length >= 1);

    const snapshots = readPromptSnapshots(path.join(root, 'data', 'bots', '_meta'), 'bot-1');
    assert.equal(snapshots.length, 1);
    assert.deepEqual(
      [...snapshots[0].toolsUsed].sort(),
      ['grep_search', 'read_file', 'run_tests'],
    );
  });
});

test('resolveBotForSession falls back to listBots() when test stub omits getBotByChatSessionId', () => {
  let listCalls = 0;
  const stubRuntime = {
    botsStore: {
      getChat: () => null,
      getBot: () => null,
      listBots: () => {
        listCalls += 1;
        return [{ id: 'stub-bot', folder: 'stub', name: 'Stub', chatSessionId: 'stub-home-1' }];
      },
    },
    workStore: null,
  };

  const resolved = resolveBotForSession(stubRuntime, { session: { id: 'stub-home-1', header: {} } });
  assert.equal(resolved?.bot?.id, 'stub-bot');
  assert.equal(resolved?.sessionId, 'stub-home-1');
  assert.equal(listCalls, 1);
});

test('createBotsStore.getBotByChatSessionId handles insert, update, clear, delete, rollback, and read-only mode', async () => {
  await withTempWorkspace('chat-index', async ({ root, registerClose }) => {
    const handle = openBotsDatabase({ dshHome: root });
    registerClose(() => handle.close());

    handle.bots.insertBot({
      id: 'b1',
      folder: 'alpha',
      name: 'Alpha',
      chatSessionId: 'sess-1',
    }, 100);
    handle.bots.insertBot({
      id: 'b2',
      folder: 'beta',
      name: 'Beta',
      chatSessionId: null,
    }, 200);

    // Lazy population on first lookup.
    assert.equal(handle.bots.getBotByChatSessionId('sess-1')?.id, 'b1');
    assert.equal(handle.bots.getBotByChatSessionId('sess-missing'), null);
    assert.equal(handle.bots.getBotByChatSessionId(''), null);
    assert.equal(handle.bots.getBotByChatSessionId(null), null);

    // Verify lazy population runs selectAllBots once and misses execute zero SQLite queries.
    let selectAllCalls = 0;
    let selectByIdCalls = 0;
    const origPrepare = handle.db.prepare.bind(handle.db);
    const spiedDb = new Proxy(handle.db, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql) => {
            const stmt = origPrepare(sql);
            if (sql === 'SELECT record FROM bots') {
              return new Proxy(stmt, {
                get(sTarget, sProp) {
                  if (sProp === 'all') {
                    return (...args) => {
                      selectAllCalls += 1;
                      return sTarget.all(...args);
                    };
                  }
                  const val = sTarget[sProp];
                  return typeof val === 'function' ? val.bind(sTarget) : val;
                },
              });
            }
            if (sql === 'SELECT record FROM bots WHERE id = ?') {
              return new Proxy(stmt, {
                get(sTarget, sProp) {
                  if (sProp === 'get') {
                    return (...args) => {
                      selectByIdCalls += 1;
                      return sTarget.get(...args);
                    };
                  }
                  const val = sTarget[sProp];
                  return typeof val === 'function' ? val.bind(sTarget) : val;
                },
              });
            }
            return stmt;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    const spiedStore = createBotsStore(spiedDb);
    assert.equal(selectAllCalls, 0, 'index must be populated lazily');
    assert.equal(spiedStore.getBotByChatSessionId('sess-missing'), null);
    assert.equal(selectAllCalls, 1, 'first lookup populates index once');
    assert.equal(selectByIdCalls, 0, 'miss must not query by id');
    for (let i = 0; i < 50; i += 1) {
      assert.equal(spiedStore.getBotByChatSessionId(`miss-${i}`), null);
    }
    assert.equal(selectAllCalls, 1, 'repeated misses must not re-scan bots table');
    assert.equal(selectByIdCalls, 0, 'repeated misses must not hit SQLite');
    assert.equal(spiedStore.getBotByChatSessionId('sess-1')?.id, 'b1');
    assert.equal(selectAllCalls, 1, 'hit must not re-scan bots table');
    assert.equal(selectByIdCalls, 1, 'hit fetches single bot row by primary key');

    // Subsequent insert updates index.
    handle.bots.insertBot({
      id: 'b3',
      folder: 'gamma',
      name: 'Gamma',
      chatSessionId: 'sess-3',
    }, 300);
    assert.equal(handle.bots.getBotByChatSessionId('sess-3')?.id, 'b3');

    // Failed insert (duplicate name) must not pollute index.
    assert.throws(() => {
      handle.bots.insertBot({
        id: 'b-dup',
        folder: 'dup',
        name: 'ALPHA',
        chatSessionId: 'sess-dup',
      }, 350);
    });
    assert.equal(handle.bots.getBotByChatSessionId('sess-dup'), null);

    // Update changing chatSessionId removes old key and maps new key.
    handle.bots.updateBot('b1', { chatSessionId: 'sess-1-v2' }, 400);
    assert.equal(handle.bots.getBotByChatSessionId('sess-1'), null);
    assert.equal(handle.bots.getBotByChatSessionId('sess-1-v2')?.id, 'b1');

    // Update clearing chatSessionId removes old key.
    handle.bots.updateBot('b1', { chatSessionId: null }, 450);
    assert.equal(handle.bots.getBotByChatSessionId('sess-1-v2'), null);

    // Update setting chatSessionId on previously null bot.
    handle.bots.updateBot('b2', { chatSessionId: 'sess-2' }, 500);
    assert.equal(handle.bots.getBotByChatSessionId('sess-2')?.id, 'b2');

    // Failed update (throwing updater) leaves index intact.
    assert.throws(() => {
      handle.bots.updateBot('b2', () => {
        throw new Error('updater-failed');
      }, 510);
    }, /updater-failed/);
    assert.equal(handle.bots.getBotByChatSessionId('sess-2')?.id, 'b2');

    // Rolled-back outer transaction must not leave stale keys.
    assert.throws(() => {
      withTransaction(handle.db, () => {
        handle.bots.insertBot({
          id: 'b-rolled-back',
          folder: 'rb',
          name: 'RolledBack',
          chatSessionId: 'sess-rb',
        }, 520);
        handle.bots.updateBot('b2', { chatSessionId: 'sess-2-rb' }, 521);
        handle.bots.deleteBot('b3');
        throw new Error('abort-tx');
      });
    }, /abort-tx/);
    assert.equal(handle.bots.getBotByChatSessionId('sess-rb'), null);
    assert.equal(handle.bots.getBotByChatSessionId('sess-2-rb'), null);
    assert.equal(handle.bots.getBotByChatSessionId('sess-2')?.id, 'b2');
    assert.equal(handle.bots.getBotByChatSessionId('sess-3')?.id, 'b3');

    // Nested savepoint rollback leaves outer transaction's changes intact.
    withTransaction(handle.db, () => {
      handle.bots.updateBot('b2', { chatSessionId: 'sess-2-outer' }, 530);
      assert.throws(() => {
        withTransaction(handle.db, () => {
          handle.bots.updateBot('b2', { chatSessionId: 'sess-2-inner' }, 531);
          throw new Error('abort-inner');
        });
      }, /abort-inner/);
    });
    assert.equal(handle.bots.getBotByChatSessionId('sess-2-inner'), null);
    assert.equal(handle.bots.getBotByChatSessionId('sess-2-outer')?.id, 'b2');

    // Delete removes key from index.
    assert.equal(handle.bots.deleteBot('b3'), true);
    assert.equal(handle.bots.getBotByChatSessionId('sess-3'), null);

    // Read-only mode (user_version > BOTS_SCHEMA_VERSION) supports lazy lookup without migrations.
    const dbPath = handle.dbPath;
    handle.db.exec(`PRAGMA user_version = ${BOTS_SCHEMA_VERSION + 1}`);
    handle.close();

    const roHandle = openBotsDatabase({ dbPath });
    registerClose(() => roHandle.close());
    assert.equal(roHandle.isReadOnly, true);
    assert.equal(roHandle.bots.isReadOnly, true);
    assert.equal(roHandle.bots.getBotByChatSessionId('sess-2-outer')?.id, 'b2');
    assert.equal(roHandle.bots.getBotByChatSessionId('sess-nonexistent'), null);
  });
});

test('the greeting belongs only to the synthetic opening turn, even before firstRun clears', async () => {
  await withTempWorkspace('first-message', async ({ root, registerClose }) => {
    const handle = openBotsDatabase({ dshHome: root });
    registerClose(() => handle.close());
    fs.mkdirSync(path.join(root, 'data', 'bots', 'alpha'), { recursive: true });
    const session = { id: 'home', header: {} };
    handle.bots.insertBot({ id: 'owner', folder: 'alpha', name: 'Alpha', chatSessionId: session.id, firstRun: true }, 100);
    const ctx = createEventCtx();
    let identity;
    ctx.systemPrompt = { section(spec) { if (spec.name === 'dsh-bots:identity') identity = spec.text; } };
    registerClose(installBotPromptAndTurnHooks(ctx, { dshHome: root, botsStore: handle.bots }));
    const render = () => identity({ agent: { id: session.id, session } });
    const userTurn = text => {
      ctx.emitSessionEvent(session, { type: 'turn/start', data: {} });
      ctx.emitSessionEvent(session, { type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind: 'user' } } });
      return render();
    };
    assert.ok(userTurn(BOT_CREATED_KICKOFF).includes(FIRST_RUN_RULES));
    ctx.emitSessionEvent(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    assert.equal(handle.bots.getBot('owner').firstRun, true);
    const first = userTurn('Inspect the code and report the result.');
    assert.ok(!first.includes(FIRST_RUN_RULES));
    assert.match(first, /bot_work_start/);
  });
});
