import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { internalSecret, storeInternalSecrets } from 'dsh-shared/internal-secret';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import { mountBotsLazy } from '../lib/bots/host-mount.js';
import { buildBotToolDefinitions, registerBotTools, registerWorkerTools } from '../lib/bots/bot-tools-registry.js';
import {
  CLOUD_CONTROL_TOKEN_KEY,
  createCloudControlBridgeClient,
  resolveCloudControlConfig,
  stripCloudControlEnv,
} from '../lib/bots/execution-carriers.js';
import { installBotPromptAndTurnHooks } from '../lib/bots/prompt-engine.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';
import { whaleOutboxFile } from '../lib/preset.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@wisle.local'], { cwd: dir, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe', windowsHide: true });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe', windowsHide: true });
}

function createFakeHostCtx() {
  const listeners = new Map();
  const registeredTools = new Map();
  const guards = [];
  const agents = new Map();
  const effects = [];
  const services = new Map();
  services.set('agents', agents);

  const tools = {
    register(def) {
      if (registeredTools.has(def.name)) {
        throw new Error(`Duplicate tool already registered: ${def.name}`);
      }
      registeredTools.set(def.name, def);
      return () => { registeredTools.delete(def.name); };
    },
    has: (name) => registeredTools.has(name),
    get: (name) => registeredTools.get(name),
    guard(fn) {
      guards.push(fn);
      return () => {
        const idx = guards.indexOf(fn);
        if (idx >= 0) guards.splice(idx, 1);
      };
    },
  };

  const ctx = {
    tools,
    webServer: { register: () => () => {} },
    skills: { registerProvider: () => () => {} },
    agentPresets: {
      register: async () => () => {},
      presetForSession: (s) => s?.header?.agentPreset ?? null,
    },
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
    on(eventName, fn) {
      const set = listeners.get(eventName) ?? new Set();
      set.add(fn);
      listeners.set(eventName, set);
      return () => { set.delete(fn); };
    },
    emit(eventName, ...args) {
      for (const fn of [...(listeners.get(eventName) ?? [])]) fn(...args);
    },
    inject(deps, fn) {
      void deps;
      return fn(ctx);
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return dispose;
    },
    get: (key) => services.get(key) ?? null,
    provide: (key, value) => { services.set(key, value); },
    _registeredTools: registeredTools,
    _guards: guards,
    _agents: agents,
    dispose() {
      while (effects.length > 0) effects.pop()?.();
    },
  };
  return ctx;
}

test('1. Control bridge reads internalSecret(DSH_CAPTAIN_CLOUD_CONTROL_TOKEN) + DSH_DESKTOP_INSTALL_URL / DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN with zero process.env token leakage', async (t) => {
  const prevOrigin = process.env.DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN;
  const prevInstallUrl = process.env.DSH_DESKTOP_INSTALL_URL;
  const prevEnvToken = process.env[CLOUD_CONTROL_TOKEN_KEY];
  const prevInternalToken = internalSecret(CLOUD_CONTROL_TOKEN_KEY);

  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      received.push({ url: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/desktop/cloud-machines') {
        res.end(JSON.stringify({
          ok: true,
          totalAuthorized: 1,
          machines: [{ machineRef: 'dev-mac', kind: 'paired-device', online: true, label: 'Mac Studio', capabilities: ['git'] }],
        }));
        return;
      }
      if (req.url === '/desktop/cloud-workspace-move') {
        res.end(JSON.stringify({
          ok: true, moveId: 'mv-1', status: 'committed',
          sourceMachineRef: body.sourceMachineRef, targetMachineRef: body.targetMachineRef,
          workspaceRef: body.workspaceRef, authEpoch: 2,
        }));
        return;
      }
      if (req.url === '/desktop/cloud-device-rpc') {
        res.end(JSON.stringify({ ok: true, reply: 'remote worker done', exitCode: 0 }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const dshHome = makeTempDir('whale-live-bridge-');
  const rt = createBotsRuntime({ ctx: null, dshHome, enableSchedulers: false, autoRecovery: false });

  t.after(async () => {
    rt.close();
    cleanupTempDir(dshHome);
    await new Promise((resolve) => server.close(resolve));
    if (prevOrigin === undefined) delete process.env.DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN;
    else process.env.DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN = prevOrigin;
    if (prevInstallUrl === undefined) delete process.env.DSH_DESKTOP_INSTALL_URL;
    else process.env.DSH_DESKTOP_INSTALL_URL = prevInstallUrl;
    if (prevEnvToken === undefined) delete process.env[CLOUD_CONTROL_TOKEN_KEY];
    else process.env[CLOUD_CONTROL_TOKEN_KEY] = prevEnvToken;
    storeInternalSecrets(prevInternalToken ? [[CLOUD_CONTROL_TOKEN_KEY, prevInternalToken]] : []);
  });

  // Zero process.env token leakage: token only in internalSecret, URL in DSH_DESKTOP_INSTALL_URL
  delete process.env[CLOUD_CONTROL_TOKEN_KEY];
  delete process.env.DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN;
  process.env.DSH_DESKTOP_INSTALL_URL = `${baseUrl}/`;
  storeInternalSecrets([[CLOUD_CONTROL_TOKEN_KEY, 'dsh_capt_stdin_secret_token']]);

  assert.equal(process.env[CLOUD_CONTROL_TOKEN_KEY], undefined);
  assert.deepEqual(resolveCloudControlConfig(), { url: baseUrl, token: 'dsh_capt_stdin_secret_token' });

  // DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN overrides DSH_DESKTOP_INSTALL_URL when set
  process.env.DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN = `${baseUrl}///`;
  assert.equal(resolveCloudControlConfig()?.url, baseUrl);

  const created = await rt.botsService.createBot({ name: 'BridgeCaptain', skipKickoff: true });
  const sid = created.sessionId || `home-${created.bot.id}`;
  rt.botsStore.upsertChat({ sessionId: sid, botId: created.bot.id, kind: 'home', origin: 'home' });
  const execCtx = {
    agent: {
      id: sid,
      session: {
        id: sid,
        header: { agentPreset: 'dsh-bot' },
        snapshotEvents: () => [{ seq: 1, type: 'turn/start' }, { seq: 2, type: 'user/message', data: { source: { kind: 'user' } } }],
      },
    },
  };

  const tools = new Map(buildBotToolDefinitions(() => rt, { confirmAction: async () => ({ ok: true }) }).map((d) => [d.name, d]));

  // bot_machine_list works out of the box via internalSecret + DSH_DESKTOP_INSTALL_URL
  const listRes = await tools.get('bot_machine_list').execute({}, execCtx);
  assert.equal(listRes.ok, true);
  const parsedList = JSON.parse(listRes.detail);
  assert.equal(parsedList.machines.length, 1);
  assert.equal(parsedList.machines[0].machineRef, 'dev-mac');

  // bot_workspace_move works out of the box
  const moveRes = await tools.get('bot_workspace_move').execute({
    requestId: 'req-move-1',
    sourceMachineRef: 'local',
    targetMachineRef: 'dev-mac',
    workspaceRef: 'ws-alpha',
    expectedAuthEpoch: 2,
  }, execCtx);
  assert.equal(moveRes.ok, true);
  assert.equal(JSON.parse(moveRes.detail).status, 'committed');

  // bot_work_start remote paired-device carrier works out of the box
  const workRes = await tools.get('bot_work_start').execute({
    machine: 'paired-device',
    machineId: 'dev-mac',
    workspaceRef: 'ws-alpha',
    prompt: 'Run diagnostics',
    awaitCompletion: true,
  }, execCtx);
  assert.equal(workRes.ok, true);
  assert.equal(JSON.parse(workRes.detail).passed, true);

  assert.equal(received.length, 3);
  for (const call of received) {
    assert.equal(call.auth, 'Bearer dsh_capt_stdin_secret_token');
  }

  // Fallback to process.env when internalSecret is empty (standalone unit test compatibility)
  storeInternalSecrets([]);
  process.env[CLOUD_CONTROL_TOKEN_KEY] = 'dsh_capt_env_fallback';
  const fallbackClient = createCloudControlBridgeClient();
  const fallbackRes = await fallbackClient.cloudMachines({ includeOffline: false });
  assert.equal(fallbackRes.ok, true);
  assert.equal(received.at(-1).auth, 'Bearer dsh_capt_env_fallback');

  // stripCloudControlEnv scrubs control keys and dsh_capt_ values for worker subprocesses
  const scrubbed = stripCloudControlEnv({
    PATH: '/usr/bin',
    DSH_CAPTAIN_CLOUD_CONTROL_TOKEN: 'dsh_capt_env_fallback',
    DSH_CAPTAIN_CLOUD_CONTROL_ORIGIN: baseUrl,
    DSH_DESKTOP_INSTALL_URL: baseUrl,
    ALIASED_TOKEN: 'dsh_capt_hidden',
  });
  assert.deepEqual(scrubbed, { PATH: '/usr/bin' });
});

test('2. Host mount & tool plugins idempotently register built-in end_turn, and silent turn/end suppresses pet & IM notifications', async (t) => {
  const dshHome = makeTempDir('whale-live-endturn-');
  const ctx = createFakeHostCtx();
  let registerEndTurnCalls = 0;

  // 2a. Prefer ctx.tools.registerEndTurn() when available on host mount, idempotently
  const ctxWithBuiltin = createFakeHostCtx();
  ctxWithBuiltin.tools.registerEndTurn = () => {
    registerEndTurnCalls += 1;
    return () => {};
  };
  const mountedBuiltin = mountBotsLazy(ctxWithBuiltin, { home: dshHome, allowLegacyMigration: false });
  t.after(() => {
    mountedBuiltin?.close();
    ctxWithBuiltin.dispose();
  });
  assert.equal(registerEndTurnCalls, 1, 'host-mount should call ctx.tools.registerEndTurn() once');
  // Calling registerBotTools on the same ctx must stay idempotent and never double-register
  const offDup = registerBotTools(ctxWithBuiltin, { getRuntime: () => null });
  offDup();
  assert.equal(registerEndTurnCalls, 1);

  // 2b. Fallback compatible end_turn registration on host-mount, dsh-bot, and dsh-bot-worker
  const mounted = mountBotsLazy(ctx, { home: dshHome, allowLegacyMigration: false });
  t.after(() => {
    mounted?.close();
    ctx.dispose();
  });

  const endTurnTool = ctx._registeredTools.get('end_turn');
  assert.ok(endTurnTool, 'host-mount should register compatible end_turn when registerEndTurn is absent');
  const concluded = [];
  const execResult = await endTurnTool.execute(
    { reason: 'nothing_to_report' },
    { concludeTurn: (opts) => concluded.push(opts) },
  );
  assert.deepEqual(concluded, [{ presentation: 'silent', reason: 'nothing_to_report' }]);
  assert.deepEqual(execResult, { ok: true, presentation: 'silent', reason: 'nothing_to_report' });

  // Separate preset-scoped registries for dsh-bot and dsh-bot-worker both get end_turn
  const botScopedCtx = createFakeHostCtx();
  const offBot = registerBotTools(botScopedCtx, { getRuntime: () => null });
  assert.ok(botScopedCtx._registeredTools.has('end_turn'));
  offBot();

  const workerScopedCtx = createFakeHostCtx();
  const offWorker = registerWorkerTools(workerScopedCtx, { getRuntime: () => null });
  assert.ok(workerScopedCtx._registeredTools.has('end_turn'));
  offWorker();

  // 2c. Silent turn/end suppresses pet outbox AND automation/IM outbound push
  const imSent = [];
  const liveCtx = createFakeHostCtx();
  const controller = {
    async create({ sessionId }) { return { sessionId }; },
    async list() { return []; },
    async prompt({ requestId, sessionId }) {
      const sessionObj = { id: sessionId, header: { agentPreset: 'dsh-bot' }, snapshotEvents: () => [] };
      queueMicrotask(() => {
        liveCtx.emit('session/event', sessionObj, { type: 'turn/start', data: {} });
        liveCtx.emit('session/event', sessionObj, { type: 'user/message', data: { source: { kind: 'dsh-bots:automation', rpcId: requestId } } });
        liveCtx.emit('session/event', sessionObj, { type: 'assistant/message', data: { content: [{ type: 'text', text: 'internal scratchpad' }] } });
        liveCtx.emit('session/event', sessionObj, { type: 'turn/end', data: { reason: { kind: 'completed', presentation: 'silent' } } });
      });
    },
  };
  const rt = createBotsRuntime({
    ctx: liveCtx,
    dshHome,
    enableSchedulers: false,
    autoRecovery: false,
    getController: () => controller,
    imOutboundBridge: {
      async sendText(payload) {
        imSent.push(payload);
        return { ok: true, delivered: true, channel: 'feishu' };
      },
    },
  });
  const offPrompt = installBotPromptAndTurnHooks(liveCtx, () => rt);
  t.after(() => {
    offPrompt();
    rt.close();
    liveCtx.dispose();
    cleanupTempDir(dshHome);
  });

  const created = await rt.botsService.createBot({ name: 'QuietCaptain', skipKickoff: true });
  const sid = created.sessionId || `home-${created.bot.id}`;
  rt.botsStore.upsertChat({ sessionId: sid, botId: created.bot.id, kind: 'home', origin: 'home' });

  // Direct silent turn/end on Home Chat must NOT write to pet-outbox.jsonl
  const homeSession = { id: sid, header: { agentPreset: 'dsh-bot' }, snapshotEvents: () => [] };
  liveCtx.emit('session/event', homeSession, { type: 'turn/start', data: {} });
  liveCtx.emit('session/event', homeSession, { type: 'assistant/message', data: { content: [{ type: 'text', text: 'Should be suppressed' }] } });
  liveCtx.emit('session/event', homeSession, { type: 'turn/end', data: { reason: { kind: 'completed', presentation: 'silent' } } });
  const outboxPath = whaleOutboxFile(dshHome);
  assert.equal(fs.existsSync(outboxPath), false, 'silent turn must not write pet-outbox notifications');

  // Automation targeting IM whose turn ends silently must NOT push to IM outbound bridge
  const auto = rt.automationsService.create({
    botId: created.bot.id,
    name: 'Hourly check',
    prompt: 'Check health silently if healthy',
    intervalMinutes: 60,
    runsIn: 'chat',
    resultsTo: { kind: 'im', channel: 'feishu', chatId: 'oc_123' },
  });
  const autoRes = await rt.automationsService.runNow(auto.id);
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.quiet, true);
  assert.equal(imSent.length, 0, 'silent automation turn must not push empty or noisy messages to IM');

  // Non-silent completed turn still notifies desktop pet outbox when desktop is not foreground
  liveCtx.emit('session/event', homeSession, { type: 'turn/start', data: {} });
  liveCtx.emit('session/event', homeSession, { type: 'assistant/message', data: { content: [{ type: 'text', text: 'Visible completion update' }] } });
  liveCtx.emit('session/event', homeSession, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  assert.equal(fs.existsSync(outboxPath), true);
  assert.match(fs.readFileSync(outboxPath, 'utf8'), /Visible completion update/);
});

test('3. subagent/brief + executionEngine feed briefAggregator (1500ms fixed window, no second debounce) and wake main Captain', async (t) => {
  const dshHome = makeTempDir('whale-live-brief-');
  const repoDir = path.join(dshHome, '..', `repo-${path.basename(dshHome)}`);
  initGitRepo(repoDir);

  let fakeNow = 10_000;
  const scheduledTimers = [];
  const ctx = createFakeHostCtx();
  const captainFollowups = [];

  const rt = createBotsRuntime({
    ctx,
    dshHome,
    enableSchedulers: false,
    autoRecovery: false,
    briefAggregator: {
      windowMs: 1500,
      now: () => fakeNow,
      setTimer: (fn, ms) => {
        const entry = { fn, ms, at: fakeNow + ms, cleared: false };
        scheduledTimers.push(entry);
        return entry;
      },
      clearTimer: (entry) => { if (entry) entry.cleared = true; },
    },
  });
  t.after(() => {
    rt.close();
    ctx.dispose();
    cleanupTempDir(dshHome);
    cleanupTempDir(repoDir);
  });

  const created = await rt.botsService.createBot({ name: 'BriefCaptain', skipKickoff: true });
  const captainSid = `captain-home-${created.bot.id}`;
  rt.botsStore.updateBot(created.bot.id, { chatSessionId: captainSid });
  rt.botsStore.upsertChat({ sessionId: captainSid, botId: created.bot.id, kind: 'home', origin: 'home' });
  ctx._agents.set(captainSid, {
    id: captainSid,
    async followup(msg) { captainFollowups.push(msg); },
  });

  // 3a. Emit two subagent/brief working envelopes within the 1500ms fixed window
  ctx.emit('subagent/brief', {
    rootRunId: captainSid,
    runId: 'sub-run-1',
    generation: 1,
    seq: 1,
    state: 'working',
    summary: 'Indexing repository',
  }, { id: captainSid });

  assert.equal(scheduledTimers.length, 1);
  assert.equal(scheduledTimers[0].ms, 1500);
  assert.equal(captainFollowups.length, 0);

  // Second working brief at t+800ms merges without sliding the 1500ms deadline
  fakeNow += 800;
  ctx.emit('subagent/brief', {
    rootRunId: captainSid,
    runId: 'sub-run-1',
    generation: 1,
    seq: 2,
    state: 'working',
    summary: 'Running tests',
  }, { id: captainSid });
  assert.equal(scheduledTimers.length, 1, 'fixed window must not schedule a sliding timer');
  assert.equal(captainFollowups.length, 0);

  // Fire the 1500ms deadline timer -> wakes main Captain immediately with merged batch
  fakeNow = 11_500;
  scheduledTimers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(captainFollowups.length, 1);
  assert.equal(captainFollowups[0].source.kind, 'dsh-bots:brief-settlement');
  assert.equal(captainFollowups[0].source.reason, 'deadline');
  assert.equal(captainFollowups[0].source.facts.length, 2);
  assert.match(captainFollowups[0].content[0].text, /Indexing repository/);
  assert.match(captainFollowups[0].content[0].text, /Running tests/);

  // 3b. executionEngine running + verifying + settled final feeds briefAggregator and wakes Captain immediately
  const execRes = await rt.executionEngine.submitExecution({
    dispatchId: 'disp-brief-local',
    botId: created.bot.id,
    parentSessionId: captainSid,
    cwd: repoDir,
    into: 'same-folder',
    useWorktree: false,
    prompt: 'Verify live brief flow',
    awaitCompletion: true,
  }, {
    runWorkerTurn: async () => ({ ok: true, reply: 'All checks green' }),
  });
  assert.equal(execRes.passed, true);
  await new Promise((resolve) => setImmediate(resolve));

  const finalWake = captainFollowups.find((m) => m.source?.reason === 'final');
  assert.ok(finalWake, 'final settlement from executionEngine must flush & wake Captain immediately');
  assert.ok(finalWake.source.facts.some((f) => f.state === 'working'));
  assert.ok(finalWake.source.facts.some((f) => f.state === 'final' && f.outcome === 'succeeded'));

  // 3c. Remote parked execution emits immediate needs_you brief & wakes Captain
  const parkedRes = await rt.executionEngine.submitExecution({
    dispatchId: 'disp-brief-parked',
    botId: created.bot.id,
    parentSessionId: captainSid,
    machine: 'paired-device',
    machineId: 'peer-1',
    workspaceRef: 'ws-peer',
    cwd: repoDir,
    prompt: 'Remote task',
    awaitCompletion: true,
  }, {
    controlBridge: {
      async cloudDeviceRpc() { return { ok: false, offline: true, code: 'device_offline' }; },
    },
  });
  assert.equal(parkedRes.parked, true);
  await new Promise((resolve) => setImmediate(resolve));

  const needsYouWake = captainFollowups.find((m) => m.source?.reason === 'needs_you');
  assert.ok(needsYouWake, 'parked execution must flush needs_you immediately to wake Captain');
  assert.ok(needsYouWake.source.facts.some((f) => f.state === 'needs_you' && f.disposition === 'parked'));
});

test('4. writableDirs server persistence & non-Git validation via bots.update, bots.get, bots.list, bots.writableDirs.validate & bot.json', async (t) => {
  const root = makeTempDir('whale-live-wdirs-');
  const dshHome = path.join(root, 'dsh-home');
  const cleanDirA = path.join(root, 'docs-export-a');
  const cleanDirB = path.join(root, 'docs-export-b');
  const gitRepoDir = path.join(root, 'my-git-repo');
  const gitSubDir = path.join(gitRepoDir, 'nested', 'docs');
  const v1WhaleDir = path.join(dshHome, 'data', 'whale');

  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(cleanDirA, { recursive: true });
  fs.mkdirSync(cleanDirB, { recursive: true });
  initGitRepo(gitRepoDir);
  fs.mkdirSync(gitSubDir, { recursive: true });
  fs.mkdirSync(v1WhaleDir, { recursive: true });

  const rt = createBotsRuntime({ ctx: null, dshHome, enableSchedulers: false, autoRecovery: false });
  t.after(() => {
    rt.close();
    cleanupTempDir(root);
  });

  const rpc = buildRpcDispatchTable(rt);
  const created = await rpc['bots.create']({ name: 'FenceCaptain', skipKickoff: true });
  const botId = created.bot.id;

  // bots.get & bots.list return default writableDirs: []
  const initialGet = rpc['bots.get']({ id: botId });
  assert.deepEqual(initialGet.writableDirs, []);
  const initialList = await rpc['bots.list']({});
  assert.deepEqual(initialList.bots.find((b) => b.id === botId)?.writableDirs, []);

  // bots.writableDirs.validate accepts valid non-Git dir and rejects Git subdir / v1 whale home
  const valOk = rpc['bots.writableDirs.validate']({ path: cleanDirA });
  assert.equal(valOk.ok, true);
  assert.equal(valOk.canonicalPath, fs.realpathSync.native(cleanDirA));

  const valGit = rpc['bots.writableDirs.validate']({ path: gitSubDir });
  assert.equal(valGit.ok, false);
  assert.match(String(valGit.code), /git/i);

  const valV1 = rpc['bots.writableDirs.validate']({ path: v1WhaleDir });
  assert.equal(valV1.ok, false);

  // bots.update accepts valid non-Git dirs, canonicalizes & deduplicates, and persists to DB + bot.json
  const updated = await rpc['bots.update']({
    id: botId,
    patch: { writableDirs: [cleanDirA, path.join(cleanDirA, '.'), cleanDirB] },
  });
  const expectedDirs = [fs.realpathSync.native(cleanDirA), fs.realpathSync.native(cleanDirB)];
  assert.deepEqual(updated.writableDirs, expectedDirs);
  assert.deepEqual(rpc['bots.get']({ id: botId }).writableDirs, expectedDirs);
  const listedAfter = await rpc['bots.list']({});
  assert.deepEqual(listedAfter.bots.find((b) => b.id === botId)?.writableDirs, expectedDirs);

  const botJson = JSON.parse(fs.readFileSync(path.join(updated.homePath, 'bot.json'), 'utf8'));
  assert.deepEqual(botJson.writableDirs, expectedDirs);

  // Hard-reject Git repository subdirectory
  await assert.rejects(
    () => rpc['bots.update']({ id: botId, patch: { writableDirs: [cleanDirA, gitSubDir] } }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.code, 'error must carry structured code');
      assert.match(err.message, /git/i);
      return true;
    },
  );

  // Hard-reject $DSH_HOME/data/whale/
  await assert.rejects(
    () => rpc['bots.update']({ id: botId, patch: { writableDirs: [v1WhaleDir] } }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.code, 'error must carry structured code');
      return true;
    },
  );

  // Hard-reject volume/filesystem root
  const fsRoot = path.parse(root).root;
  await assert.rejects(
    () => rpc['bots.update']({ id: botId, patch: { writableDirs: [fsRoot] } }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err.code, 'filesystem_root_denied');
      return true;
    },
  );

  // Previously saved valid writableDirs remain intact after rejected updates
  assert.deepEqual(rpc['bots.get']({ id: botId }).writableDirs, expectedDirs);
});
