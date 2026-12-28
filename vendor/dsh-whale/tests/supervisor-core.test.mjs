import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listBindableWorkspaces,
  listRegisteredWorkspacesSync,
  resolveBoundWorkspaceContext,
  resolveDefaultLocalBoundCwd,
  validateLocalWorkspaceCwd,
} from '../lib/bots/service-projects.js';
import { buildBotToolDefinitions, WORKER_ALLOWED_TOOLS } from '../lib/bots/bot-tools-registry.js';
import {
  BOT_NON_OWNER_IM_ALLOWED_TOOLS,
  BOT_READ_ONLY_ALLOWED_TOOLS,
  BOT_TAINT_SENSITIVE_TOOLS,
  evaluateBotToolGuard,
  installBotToolGuard,
} from '../lib/bots/bot-tools-guard.js';
import { evaluateLookAroundToolPolicy, LOOK_AROUND_ALLOWED_TOOLS } from '../lib/bots/look-around-service.js';
import {
  formatKnownWorkspacesSection,
  installBotPromptAndTurnHooks,
  resolveBotForSession,
} from '../lib/bots/prompt-engine.js';
import {
  applySessionPermissionPreset,
  installAgentPermissionSync,
  resolveEffectiveBotPermission,
  syncHomeChatPresentation,
} from '../lib/bots/permission-sync.js';
import { createSessionRuntime } from '../lib/bots/session-runtime.js';
import { botsRootDir, initBotHome } from '../lib/bots/fs-home.js';
import { BOT_PRESET_ID, BOT_WORKER_PRESET_ID, botWorkerPresetDefinition } from '../lib/preset.js';
import {
  createCloudConfirmationProvider,
  createHarnessApprovalConfirmationProvider,
  getConfirmationProvider,
  withConfirmationProvider,
} from '../lib/confirmation-provider.js';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';
import { resolveLiveAgentPreset } from '../lib/preset.js';
import { BOT_TEMPLATES_CODING } from '../src/shared/bot-template-catalog-a.js';
import { BOT_TEMPLATES_PERSONAL } from '../src/shared/bot-template-catalog-b.js';
import { BOT_BUILTIN_SKILLS_PART_B } from '../src/shared/bot-builtin-skills-b.js';

function removeTempDirSync(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => removeTempDirSync(dir));
  return dir;
}

function makeBotTestHarness(t, opts = {}) {
  const root = makeTempDir(t, 'dsh-supervisor-core-');
  const dshHome = path.join(root, 'dsh-home');
  const bots = new Map();
  const chats = new Map();
  const sessions = new Map();
  const workspaces = Array.isArray(opts.workspaces) ? opts.workspaces : [];
  const startCalls = [];
  const rollbackCalls = [];
  const worktreeRecords = [];
  const eventListeners = new Map();

  const bot = {
    id: opts.botId || 'bot-sup-1',
    name: opts.botName || 'SupervisorBot',
    folder: opts.botFolder || 'supervisor-bot',
    chatSessionId: opts.homeSid || 'bot-home-sup-1',
    permissionMode: opts.permissionMode ?? 'workspace-write',
    projectId: opts.projectId ?? null,
    handedPairedWorkspaces: opts.handedPairedWorkspaces ?? [],
    firstRun: false,
  };
  bots.set(bot.id, bot);
  chats.set(bot.chatSessionId, { sessionId: bot.chatSessionId, botId: bot.id, kind: 'home', origin: 'home' });
  initBotHome(path.join(botsRootDir(dshHome), bot.folder), bot);

  const subagents = {
    providers: () => [{ name: 'spawn', local: true, continuable: true }],
    async startActivation(spec) {
      startCalls.push(spec);
      if (opts.failStart) throw new Error('start-activation-boom');
      return {
        childId: `child-${startCalls.length}`,
        name: `worker-${startCalls.length}`,
        result: Promise.resolve({
          stopReason: 'completed',
          worktree: spec.worktree ? { worktreePath: spec.worktree.path, branch: spec.worktree.branch, status: 'retained' } : undefined,
        }),
        dispose: async () => {},
      };
    },
  };

  const services = new Map([
    ['workspaceRegistry', { list: () => workspaces, get: (id) => workspaces.find((w) => w.id === id) ?? null }],
    ['sessions', { get: (id) => sessions.get(id) ?? null }],
    ['subagents', subagents],
    ...(opts.scheduleService ? [['schedule', opts.scheduleService]] : []),
  ]);

  const ctx = {
    get: (k) => services.get(k) ?? null,
    on: (name, fn) => {
      const list = eventListeners.get(name) ?? [];
      list.push(fn);
      eventListeners.set(name, list);
      return () => {};
    },
    emit: (name, ...args) => {
      for (const fn of eventListeners.get(name) ?? []) fn(...args);
    },
  };

  const runtime = {
    dshHome,
    ctx,
    schedulesBridge: opts.schedulesBridge ?? null,
    botsStore: {
      getBot: (id) => bots.get(id) ?? null,
      listBots: () => [...bots.values()],
      updateBot: (id, patch) => {
        const cur = bots.get(id);
        if (!cur) return null;
        const next = { ...cur, ...patch };
        bots.set(id, next);
        return next;
      },
      getChat: (sid) => chats.get(sid) ?? null,
      upsertChat: (row) => { chats.set(row.sessionId, row); return row; },
      listChats: (bid) => [...chats.values()].filter((c) => c.botId === bid),
    },
    workStore: {
      getWorkByDispatch: () => null,
      listWork: () => [],
      upsertWorktreeRecord: (rec) => { worktreeRecords.push(rec); return rec; },
    },
    itemsStore: { listItems: () => [] },
    eventBus: { emit: () => {} },
  };

  const makeExec = ({ sessionId = bot.chatSessionId, preset = BOT_PRESET_ID, events = null, callId = 'call-1', sessionKind = null } = {}) => {
    const session = {
      id: sessionId,
      header: { agentPreset: preset, cwd: path.join(botsRootDir(dshHome), bot.folder) },
      ...(events ? { snapshotEvents: () => events } : {}),
    };
    sessions.set(sessionId, session);
    return {
      callId,
      ...(sessionKind ? { sessionKind } : {}),
      agent: { id: sessionId, ctx, session },
    };
  };

  return { root, dshHome, bot, bots, chats, sessions, runtime, ctx, startCalls, rollbackCalls, worktreeRecords, eventListeners, makeExec };
}

test('service-projects: listRegisteredWorkspacesSync retains timestamps/sessionCount while listBindableWorkspaces keeps exact shape', async (t) => {
  const base = makeTempDir(t, 'dsh-proj-sync-');
  const dshHome = path.join(base, 'dsh-home');
  const repoA = path.join(base, 'repo-a');
  const repoB = path.join(base, 'repo-b');
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const hostCtx = {
    get: (k) => (k === 'workspaceRegistry' ? {
      list: () => [
        { id: 'bot-ws:ignored', title: 'Internal Bot WS', path: repoB },
        { id: 'ws-a', title: 'Repo A', path: repoA, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-05-01T00:00:00Z', sessionIds: ['s1', 's2'] },
        { id: 'ws-tmp-root', title: 'Tmp Root', path: os.tmpdir() },
        { id: 'ws-v1', title: 'V1 Whale', path: path.join(dshHome, 'data', 'whale') },
      ],
    } : null),
  };

  const syncList = listRegisteredWorkspacesSync(hostCtx, { dshHome });
  assert.equal(syncList.length, 1);
  assert.equal(syncList[0].id, 'ws-a');
  assert.equal(syncList[0].updatedAt, '2026-05-01T00:00:00Z');
  assert.equal(syncList[0].createdAt, '2026-01-01T00:00:00Z');
  assert.equal(syncList[0].sessionCount, 2);

  const bindable = await listBindableWorkspaces(hostCtx, { dshHome });
  assert.deepEqual(bindable.workspaces, [{
    id: 'ws-a',
    title: 'Repo A',
    path: fs.realpathSync.native(repoA),
    kind: 'workspace',
  }]);

  assert.equal(resolveDefaultLocalBoundCwd(hostCtx, { projectId: 'ws-a' }, { dshHome }), fs.realpathSync.native(repoA));
  assert.equal(validateLocalWorkspaceCwd(os.tmpdir(), { dshHome }).ok, false);
  assert.equal(validateLocalWorkspaceCwd(path.join(dshHome, 'data', 'whale'), { dshHome }).ok, false);
});

test('bot_list_workspaces: 0ms priority aggregation, needs_rebind, realpath dedup, O(1) isGitRepo, query filter, and non-owner/taint refusal', async (t) => {
  const base = makeTempDir(t, 'dsh-ws-tool-');
  const repoGit = path.join(base, 'repo-git');
  const repoPlain = path.join(base, 'repo-plain');
  const repoLegacy = path.join(base, 'repo-legacy');
  const symlinkAlias = path.join(base, 'repo-git-link');
  fs.mkdirSync(path.join(repoGit, '.git'), { recursive: true });
  fs.mkdirSync(repoPlain, { recursive: true });
  fs.mkdirSync(repoLegacy, { recursive: true });
  fs.symlinkSync(repoGit, symlinkAlias, process.platform === 'win32' ? 'junction' : 'dir');

  const h = makeBotTestHarness(t, {
    projectId: 'missing-bound-ws',
    handedPairedWorkspaces: [{ environmentId: 'local', worktreeId: repoGit, at: 1700000001000 }],
    workspaces: [
      { id: 'ws-git-dup', title: 'Git Dup', path: symlinkAlias, updatedAt: 1700000002000, sessionCount: 3 },
      { id: 'ws-plain', title: 'Plain Docs', path: repoPlain, updatedAt: 1700000005000, sessionCount: 1 },
    ],
  });
  const legacyDir = path.join(h.dshHome, 'projects', 'legacy-1');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'project.json'), JSON.stringify({ title: 'Legacy App', path: repoLegacy }), 'utf8');

  const tools = new Map(buildBotToolDefinitions(() => h.runtime).map((d) => [d.name, d]));
  const listTool = tools.get('bot_list_workspaces');
  assert.ok(listTool);

  const res = await listTool.execute({ includeLegacy: true }, h.makeExec());
  assert.equal(res.ok, true);
  const data = JSON.parse(res.detail);
  assert.equal(data.workspaces.length, 4);
  // 1. Bound (broken -> needs_rebind)
  assert.equal(data.workspaces[0].source, 'bound');
  assert.equal(data.workspaces[0].status, 'needs_rebind');
  assert.equal(data.workspaces[0].needsRebind, true);
  // 2. Handed (deduped with symlinked registry entry, retains sessionCount=3 and isGitRepo=true)
  assert.equal(data.workspaces[1].source, 'handed');
  assert.equal(data.workspaces[1].path, fs.realpathSync.native(repoGit));
  assert.equal(data.workspaces[1].isGitRepo, true);
  assert.equal(data.workspaces[1].sessionCount, 3);
  // 3. Registry
  assert.equal(data.workspaces[2].source, 'registry');
  assert.equal(data.workspaces[2].isGitRepo, false);
  // 4. Legacy
  assert.equal(data.workspaces[3].source, 'legacy');
  assert.equal(data.workspaces[3].title, 'Legacy App');

  // Case-insensitive query filter
  const filtered = JSON.parse((await listTool.execute({ query: 'PLAIN', includeLegacy: false }, h.makeExec())).detail);
  assert.equal(filtered.workspaces.length, 1);
  assert.equal(filtered.workspaces[0].id, 'ws-plain');

  // Non-owner IM refusal
  const guestEvents = [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-im:inbound', rpcId: 'feishu-guest-private-1111' } } },
  ];
  const guestRes = await listTool.execute({}, h.makeExec({ events: guestEvents }));
  assert.equal(guestRes.ok, false);
  assert.equal(JSON.parse(guestRes.detail).code, 'BOT_NON_OWNER_IM_BLOCKED');

  // Irreversible tainted session refusal (even on later owner turn)
  const taintedEvents = [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-im:inbound', speaker: { role: 'guest', chat: 'group' } } } },
    { seq: 3, type: 'turn/end', data: {} },
    { seq: 4, type: 'turn/start', data: {} },
    { seq: 5, type: 'user/message', data: { source: { kind: 'user' } } },
  ];
  const taintRes = await listTool.execute({}, h.makeExec({ events: taintedEvents }));
  assert.equal(taintRes.ok, false);
  assert.equal(JSON.parse(taintRes.detail).code, 'BOT_SESSION_TAINTED_BLOCKED');
});

test('bot_delegate: local startActivation (environment.cwd + agentPreset + sandboxModeOverride + delegatedApproval), worktree rollback, non-owner/taint refusal, boundary rejection', async (t) => {
  const base = makeTempDir(t, 'dsh-delegate-');
  const repo = path.join(base, 'app-repo');
  const wtDir = path.join(base, 'wt-branch-1');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  const h = makeBotTestHarness(t, {
    projectId: 'ws-app',
    workspaces: [{ id: 'ws-app', title: 'App Repo', path: repo }],
  });
  const rolledBack = [];
  const tools = new Map(buildBotToolDefinitions(() => h.runtime, {
    createSubagentWorktree: async (cwd, opts) => ({
      path: wtDir,
      branch: `subagent/${opts.nameHint}`,
      baseCommit: 'abc1234',
      repoRoot: cwd,
      gitCommonDir: path.join(cwd, '.git'),
      baseMode: opts.baseMode,
    }),
    rollbackSubagentWorktree: async (spec) => { rolledBack.push(spec.path); },
  }).map((d) => [d.name, d]));
  const delegateTool = tools.get('bot_delegate');
  assert.ok(delegateTool);

  // 1. Interactive owner workspace-write with worktree isolation
  const writeRes = await delegateTool.execute({
    description: 'Fix auth bug',
    prompt: 'Fix token refresh and run tests.',
    mode: 'workspace-write',
    isolation: 'worktree',
    verifyCmd: 'npm test',
    model: 'deepseek-reasoner',
  }, h.makeExec({ callId: 'call-wt-1' }));
  assert.equal(writeRes.ok, true, writeRes.detail);
  const spec = h.startCalls[0];
  // CRITICAL: cwd & agentPreset are inside `environment`, NOT top-level!
  assert.equal(spec.cwd, undefined);
  assert.equal(spec.agentPreset, undefined);
  assert.equal(spec.environment.cwd, wtDir);
  assert.equal(spec.environment.agentPreset, BOT_WORKER_PRESET_ID);
  assert.equal(spec.sandboxModeOverride, 'workspace-write');
  assert.equal(spec.delegatedApproval, true);
  assert.equal(spec.worktree.branch, 'subagent/fix-auth-bug');
  assert.deepEqual(spec.agentOptions, { model: 'deepseek-reasoner', reasoningEffort: 'high' });
  assert.equal(h.runtime.delegationLinks.get('child-1')?.callId, 'call-wt-1');
  assert.equal(h.worktreeRecords.length >= 1, true);

  // 2. Unattended pulse allows read-only with delegatedApproval: false and blocks write mode
  const pulseEvents = [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-whale:pulse', rpcId: 'whale-pulse-1' } } },
  ];
  const pulseWrite = await delegateTool.execute({
    description: 'Pulse write', prompt: 'edit file', mode: 'workspace-write',
  }, h.makeExec({ events: pulseEvents }));
  assert.equal(pulseWrite.ok, false);

  const pulseRead = await delegateTool.execute({
    description: 'Pulse inspect', prompt: 'read status', mode: 'read-only',
  }, h.makeExec({ events: pulseEvents }));
  assert.equal(pulseRead.ok, true, pulseRead.detail);
  assert.equal(h.startCalls[1].sandboxModeOverride, 'read-only');
  assert.equal(h.startCalls[1].delegatedApproval, false);
  assert.equal(h.startCalls[1].environment.cwd, fs.realpathSync.native(repo));

  // 3. Non-owner IM & tainted session refusal
  const guestEvents = [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-im:inbound', rpcId: 'feishu-guest-private-aaaa' } } },
  ];
  const guestRes = await delegateTool.execute({ description: 'x', prompt: 'y', mode: 'read-only' }, h.makeExec({ events: guestEvents }));
  assert.equal(guestRes.ok, false);
  assert.equal(JSON.parse(guestRes.detail).code, 'BOT_NON_OWNER_IM_BLOCKED');

  const taintEvents = [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-im:inbound', speaker: { role: 'guest', chat: 'group' } } } },
    { seq: 3, type: 'turn/end', data: {} },
    { seq: 4, type: 'turn/start', data: {} },
    { seq: 5, type: 'user/message', data: { source: { kind: 'user' } } },
  ];
  const taintRes = await delegateTool.execute({ description: 'x', prompt: 'y', mode: 'read-only' }, h.makeExec({ events: taintEvents }));
  assert.equal(taintRes.ok, false);
  assert.equal(JSON.parse(taintRes.detail).code, 'BOT_SESSION_TAINTED_BLOCKED');

  // 4. Boundary rejections: os.tmpdir() root, botsRootDir, v1 whale home, $HOME
  for (const badPath of [os.tmpdir(), botsRootDir(h.dshHome), path.join(h.dshHome, 'data', 'whale'), os.homedir()]) {
    const badRes = await delegateTool.execute({
      description: 'bad', prompt: 'nope', workspace: badPath, mode: 'read-only',
    }, h.makeExec());
    assert.equal(badRes.ok, false, `Expected boundary refusal for ${badPath}`);
  }

  // 5. Worktree rollback when startActivation fails
  const failHarness = makeBotTestHarness(t, {
    projectId: 'ws-app',
    workspaces: [{ id: 'ws-app', title: 'App Repo', path: repo }],
    failStart: true,
  });
  const failDelegate = new Map(buildBotToolDefinitions(() => failHarness.runtime, {
    createSubagentWorktree: async (cwd) => ({
      path: wtDir, branch: 'subagent/fail', baseCommit: 'abc', repoRoot: cwd, gitCommonDir: path.join(cwd, '.git'),
    }),
    rollbackSubagentWorktree: async (wt) => { rolledBack.push(wt.path); },
  }).map((d) => [d.name, d])).get('bot_delegate');
  const failRes = await failDelegate.execute({
    description: 'Fail start', prompt: 'boom', mode: 'workspace-write', isolation: 'worktree',
  }, failHarness.makeExec());
  assert.equal(failRes.ok, false);
  assert.deepEqual(rolledBack, [wtDir]);

  // 6. Remote / Cloud target routes through executionEngine.submitExecution behind unified return contract
  const submittedSpecs = [];
  const remoteHarness = makeBotTestHarness(t, {
    projectId: 'ws-app',
    workspaces: [{ id: 'ws-app', title: 'App Repo', path: repo }],
  });
  remoteHarness.runtime.executionEngine = {
    async submitExecution(submitSpec) {
      submittedSpecs.push(submitSpec);
      return { dispatchId: 'dsp-cloud-1', executionId: 'exec-cloud-1', state: 'queued' };
    },
  };
  const remoteDelegate = new Map(buildBotToolDefinitions(() => remoteHarness.runtime, {
    confirmAction: async () => ({ ok: true }),
    controlBridge: {
      cloudMachines: async () => ({
        ok: true,
        machines: [{ machineRef: 'cloud:gpu-1', kind: 'cloud', online: true, capabilities: ['code', 'report'], label: 'GPU 1' }],
      }),
    },
  }).map((d) => [d.name, d])).get('bot_delegate');
  const remoteRes = await remoteDelegate.execute({
    description: 'Cloud compile',
    prompt: 'Build and test on cloud GPU',
    target: 'cloud:gpu-1',
    workspace: repo,
    mode: 'workspace-write',
  }, remoteHarness.makeExec({ callId: 'call-remote-1' }));
  assert.equal(remoteRes.ok, true, remoteRes.detail);
  const remotePayload = JSON.parse(remoteRes.detail);
  assert.equal(remotePayload.kind, 'remote');
  assert.equal(remotePayload.dispatchId, 'dsp-cloud-1');
  assert.equal(remotePayload.childId, 'dsp-cloud-1');
  assert.equal(submittedSpecs.length, 1);
  assert.equal(submittedSpecs[0].machineKind, 'cloud');

  // 7. Major #3: local bot_delegate validates deliverableChecks early and runs them on completion
  const badCheckRes = await delegateTool.execute({
    description: 'Bad check',
    prompt: 'Write report',
    mode: 'workspace-write',
    deliverableChecks: [{ type: 'bogus_type', path: 'out.md' }],
  }, h.makeExec());
  assert.equal(badCheckRes.ok, false);
  assert.match(badCheckRes.detail, /Unsupported deliverable check type/);

  const reportFile = path.join(repo, 'deliverable.md');
  fs.writeFileSync(reportFile, '# Final Report\n\nAll good.\n', 'utf8');
  let resolveLocalChild;
  const checkHarness = makeBotTestHarness(t, {
    projectId: 'ws-app',
    workspaces: [{ id: 'ws-app', title: 'App Repo', path: repo }],
  });
  checkHarness.runtime.subagents = {
    providers: () => [{ name: 'spawn', local: true }],
    startActivation: async (spec) => {
      checkHarness.startCalls.push(spec);
      return {
        childId: 'child-check-1',
        name: 'child-check-1',
        result: new Promise((resolve) => { resolveLocalChild = resolve; }),
      };
    },
  };
  const checkDelegate = new Map(buildBotToolDefinitions(() => checkHarness.runtime, {}).map((d) => [d.name, d])).get('bot_delegate');
  const localCheckExec = checkHarness.makeExec({ callId: 'call-chk-1' });
  // Also exercise Major #4: live llm.listProviders + session.modelSelection.provider
  localCheckExec.agent.session.modelSelection = { provider: 'deepseek' };
  localCheckExec.agent.ctx = {
    subagents: checkHarness.runtime.subagents,
    llm: { listProviders: () => [{ id: 'deepseek' }, { id: 'openai' }] },
  };
  const checkRes = await checkDelegate.execute({
    description: 'Write report',
    prompt: 'Generate deliverable.md',
    mode: 'workspace-write',
    model: 'od/kimi-k3.2-flash',
    deliverableChecks: [{ type: 'heading', path: 'deliverable.md', text: 'Final Report' }],
  }, localCheckExec);
  assert.equal(checkRes.ok, true, checkRes.detail);
  const checkPayload = JSON.parse(checkRes.detail);
  assert.equal(checkPayload.deliverableChecksCount, 1);
  assert.equal(checkPayload.deliverableChecksMode, 'on_completion');
  // Since 'od' is not in llm.listProviders(), keep parentProvider 'deepseek' and full model id
  assert.deepEqual(checkHarness.startCalls[0].agentOptions, {
    provider: 'deepseek',
    model: 'od/kimi-k3.2-flash',
    reasoningEffort: 'high',
  });
  resolveLocalChild({ status: 'completed' });
  await new Promise((r) => setTimeout(r, 20));
  const settledLink = checkHarness.runtime.delegationLinks.get('child-check-1');
  assert.equal(settledLink.deliverableCheckReport.status, 'passed');
  assert.match(settledLink.deliverableChecksSummary, /交付校验通过 \(1\/1\)/);
});

test('security guards: render_ui, schedule_* scoping, bot_list_workspaces/bot_delegate, Look Around, and worker preset ask-user removal', async (t) => {
  // P1-1: dsh-bot-worker removes @deepseek-ai/dsh-tool-ask-user
  const workerPreset = botWorkerPresetDefinition('/tmp/fake-dsh');
  assert.equal(workerPreset.plugins.some((p) => p.name === '@deepseek-ai/dsh-tool-ask-user'), false);
  assert.equal(WORKER_ALLOWED_TOOLS.includes('bot_list_workspaces'), false);
  assert.equal(WORKER_ALLOWED_TOOLS.includes('bot_delegate'), false);

  // Guard set invariants
  assert.equal(BOT_READ_ONLY_ALLOWED_TOOLS.has('render_ui'), true);
  assert.equal(BOT_READ_ONLY_ALLOWED_TOOLS.has('whale_ui_guide'), true);
  assert.equal(BOT_READ_ONLY_ALLOWED_TOOLS.has('bot_list_workspaces'), true);
  assert.equal(BOT_READ_ONLY_ALLOWED_TOOLS.has('schedule_list'), true);
  assert.equal(BOT_READ_ONLY_ALLOWED_TOOLS.has('schedule_view'), true);
  for (const excluded of ['render_ui', 'whale_ui_guide', 'schedule_list', 'schedule_view', 'bot_list_workspaces', 'bot_delegate']) {
    assert.equal(BOT_NON_OWNER_IM_ALLOWED_TOOLS.has(excluded), false, `${excluded} must NOT be in BOT_NON_OWNER_IM_ALLOWED_TOOLS`);
    assert.equal(BOT_TAINT_SENSITIVE_TOOLS.has(excluded), true, `${excluded} MUST be in BOT_TAINT_SENSITIVE_TOOLS`);
  }
  assert.equal(BOT_TAINT_SENSITIVE_TOOLS.has('schedule_create'), true);
  assert.equal(BOT_TAINT_SENSITIVE_TOOLS.has('schedule_edit'), true);

  // Look Around allowlist & policy
  assert.equal(LOOK_AROUND_ALLOWED_TOOLS.has('bot_list_workspaces'), true);
  assert.equal(LOOK_AROUND_ALLOWED_TOOLS.has('render_ui'), false);
  assert.equal(evaluateLookAroundToolPolicy('bot_list_workspaces', { query: 'api' }).allowed, true);
  assert.equal(evaluateLookAroundToolPolicy('bot_delegate', { mode: 'read-only', description: 'scan', prompt: 'read' }).allowed, true);
  assert.equal(evaluateLookAroundToolPolicy('bot_delegate', { mode: 'workspace-write', description: 'edit', prompt: 'fix' }).allowed, false);
  assert.equal(evaluateLookAroundToolPolicy('render_ui', { html: '<div/>' }).allowed, false);

  const scheduleRows = new Map([
    ['sched-own', { id: 'sched-own', metadata: { botId: 'bot-sup-1' } }],
    ['sched-other', { id: 'sched-other', metadata: { botId: 'bot-other-2' } }],
    ['sched-personal', { id: 'sched-personal', metadata: {} }],
  ]);
  const h = makeBotTestHarness(t, {
    scheduleService: { view: async ({ id }) => scheduleRows.get(id) ?? null },
    schedulesBridge: { getScheduleOwnerBotId: (id) => scheduleRows.get(id)?.metadata?.botId ?? null },
  });

  // Pulse turn denies render_ui, schedule_create/edit, and write bot_delegate
  const pulseEvents = [
    { seq: 1, type: 'turn/start', data: {} },
    { seq: 2, type: 'user/message', data: { source: { kind: 'dsh-whale:pulse', rpcId: 'whale-pulse-99' } } },
  ];
  assert.equal(evaluateBotToolGuard(h.runtime, { ...h.makeExec({ events: pulseEvents }), name: 'render_ui' })?.info?.code, 'BOT_RENDER_UI_BLOCKED');
  assert.equal(evaluateBotToolGuard(h.runtime, { ...h.makeExec({ events: pulseEvents }), name: 'whale_ui_guide' })?.info?.code, 'BOT_RENDER_UI_BLOCKED');
  assert.equal(evaluateBotToolGuard(h.runtime, { ...h.makeExec({ events: pulseEvents }), name: 'schedule_create' })?.info?.code, 'BOT_PULSE_BLOCKED');
  assert.equal(evaluateBotToolGuard(h.runtime, { ...h.makeExec({ events: pulseEvents }), name: 'schedule_edit' })?.info?.code, 'BOT_PULSE_BLOCKED');
  assert.equal(evaluateBotToolGuard(h.runtime, { ...h.makeExec({ events: pulseEvents }), name: 'bot_delegate', arguments: { mode: 'workspace-write' } })?.info?.code, 'BOT_PULSE_BLOCKED');
  assert.equal(evaluateBotToolGuard(h.runtime, { ...h.makeExec({ events: pulseEvents }), name: 'bot_delegate', arguments: { mode: 'read-only' } }), undefined);

  // Sync schedule ownership scoping
  assert.equal(evaluateBotToolGuard(h.runtime, { ...h.makeExec(), name: 'schedule_view', arguments: { id: 'sched-own' } }), undefined);
  assert.equal(evaluateBotToolGuard(h.runtime, { ...h.makeExec(), name: 'schedule_view', arguments: { id: 'sched-other' } })?.info?.code, 'BOT_SCHEDULE_SCOPE_BLOCKED');
  assert.equal(evaluateBotToolGuard(h.runtime, { ...h.makeExec(), name: 'schedule_edit', arguments: { id: 'sched-personal' } })?.info?.code, 'BOT_SCHEDULE_SCOPE_BLOCKED');

  // Async tools/pre-execute schedule ownership scoping via installBotToolGuard
  let preExecHandler = null;
  const guardCtx = {
    get: (k) => h.ctx.get(k),
    tools: { guard: () => () => {} },
    on: (ev, fn) => { if (ev === 'tools/pre-execute') preExecHandler = fn; return () => {}; },
  };
  installBotToolGuard(guardCtx, () => h.runtime);
  assert.ok(preExecHandler);
  const allowOwn = await preExecHandler({ ...h.makeExec(), name: 'schedule_view', arguments: { id: 'sched-own' } }, async () => ({ kind: 'allow' }));
  assert.equal(allowOwn.kind, 'allow');
  const denyOther = await preExecHandler({ ...h.makeExec(), name: 'schedule_view', arguments: { id: 'sched-other' } }, async () => ({ kind: 'allow' }));
  assert.equal(denyOther.kind, 'deny');
  assert.equal(denyOther.info.code, 'BOT_SCHEDULE_SCOPE_BLOCKED');
});

test('prompt-engine: resolveWorkerBot parent walking, dynamic dsh-bots:known-workspaces (order 312), and Supervisor charter', async (t) => {
  const base = makeTempDir(t, 'dsh-prompt-sup-');
  const boundRepo = path.join(base, 'bound-repo');
  const otherRepos = Array.from({ length: 12 }, (_, i) => {
    const dir = path.join(base, `repo-${String(i).padStart(2, '0')}`);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    return { id: `ws-${i}`, title: `Repo ${i}`, path: dir, updatedAt: 1700000000000 + i * 1000 };
  });
  fs.mkdirSync(boundRepo, { recursive: true });

  const h = makeBotTestHarness(t, {
    projectId: 'ws-bound',
    workspaces: [{ id: 'ws-bound', title: 'Bound Repo', path: boundRepo }, ...otherRepos],
  });

  // Multi-hop parentSession walking for startActivation-spawned dsh-bot-worker child
  h.sessions.set(h.bot.chatSessionId, { id: h.bot.chatSessionId, header: { agentPreset: BOT_PRESET_ID } });
  h.sessions.set('mid-child-1', { id: 'mid-child-1', header: { agentPreset: BOT_WORKER_PRESET_ID, origin: 'subagent', parentSession: h.bot.chatSessionId } });
  const leafSession = { id: 'leaf-child-2', header: { agentPreset: BOT_WORKER_PRESET_ID, origin: 'subagent', parentSessionId: 'mid-child-1' } };
  const resolvedLeaf = resolveBotForSession(h.runtime, {
    agent: { id: 'leaf-child-2', ctx: h.ctx, session: leafSession },
  }, h.ctx);
  assert.equal(resolvedLeaf?.bot?.id, h.bot.id);
  assert.equal(resolvedLeaf?.isWorker, true);

  // formatKnownWorkspacesSection caps at 10 and deduplicates bound workspace
  const knownText = formatKnownWorkspacesSection(h.runtime, h.bot);
  assert.match(knownText, /## Known Workspaces/);
  assert.equal(knownText.includes('Bound Repo'), false);
  const bulletLines = knownText.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(bulletLines.length, 10);

  // Hook registration order: 312, gated against tainted sessions, and identity prompt has Supervisor charter
  const registeredSections = [];
  const registeredContexts = [];
  const promptCtx = {
    ...h.ctx,
    systemPrompt: {
      section: (s) => { registeredSections.push(s); return () => {}; },
      context: (c) => { registeredContexts.push(c); return () => {}; },
    },
  };
  const dispose = installBotPromptAndTurnHooks(promptCtx, () => h.runtime);
  t.after(dispose);

  const kwHook = registeredContexts.find((c) => c.name === 'dsh-bots:known-workspaces');
  assert.equal(kwHook?.order, 312);
  const ownerAssemble = { agent: { id: h.bot.chatSessionId, session: { id: h.bot.chatSessionId, header: { agentPreset: BOT_PRESET_ID } } } };
  assert.match(kwHook.text(ownerAssemble), /## Known Workspaces/);

  const taintedAssemble = {
    agent: {
      id: h.bot.chatSessionId,
      session: {
        id: h.bot.chatSessionId,
        header: { agentPreset: BOT_PRESET_ID },
        snapshotEvents: () => [{ seq: 1, type: 'user/message', data: { source: { speaker: { role: 'guest', chat: 'group' } } } }],
      },
    },
  };
  assert.equal(kwHook.text(taintedAssemble), '');

  const identityHook = registeredSections.find((s) => s.name === 'dsh-bots:identity');
  const identityText = identityHook.text(ownerAssemble);
  assert.match(identityText, /bot_list_workspaces/);
  assert.match(identityText, /bot_delegate/);
  assert.match(identityText, /ask_user_question/);
  assert.match(identityText, /render_ui/);
  assert.match(identityText, /todo_write/);
});

test('permission-sync & session-runtime: preserve rightbar:none, exempt origin===subagent, and retain worktreeId in custom takeOverWorkspace prompt', async (t) => {
  // 1. syncHomeChatPresentation preserves rightbar: 'none'
  const presCalls = [];
  await syncHomeChatPresentation({
    controller: { setPresentation: async (spec) => { presCalls.push(spec); } },
    sessionId: 'home-1',
    owner: 'dsh-bots:home',
    title: 'RenamedBot',
  });
  assert.deepEqual(presCalls[0], {
    sessionId: 'home-1',
    presentation: { owner: 'dsh-bots:home', title: 'RenamedBot', rightbar: 'none' },
  });

  // 2. Subagent child (`origin === 'subagent'`) is exempt from raw permissionPresets.set overwrite
  const setCalls = [];
  const listeners = new Map();
  const childSess = { id: 'child-sub-1', header: { agentPreset: BOT_WORKER_PRESET_ID, origin: 'subagent' } };
  const fakeCtx = {
    get: (k) => {
      if (k === 'permissionPresets') return { names: ['read-only', 'workspace-write'], defaultPreset: 'workspace-write', set: (s, p) => setCalls.push({ id: s.id, p }) };
      if (k === 'sessions') return { get: (id) => (id === 'child-sub-1' ? childSess : null) };
      return null;
    },
    on: (ev, fn) => { listeners.set(ev, fn); return () => {}; },
  };
  const fakeStore = {
    getChat: () => ({ botId: 'b1', kind: 'worker' }),
    getBot: () => ({ id: 'b1', permissionMode: 'full-access', chatSessionId: 'home-1' }),
    listBots: () => [{ id: 'b1', permissionMode: 'full-access', chatSessionId: 'home-1' }],
  };
  const directRes = applySessionPermissionPreset({ ctx: fakeCtx, sessionId: 'child-sub-1', mode: 'full-access', session: childSess });
  assert.equal(directRes.applied, false);
  assert.equal(directRes.skipped, 'subagent');
  assert.equal(setCalls.length, 0);

  const offSync = installAgentPermissionSync({ ctx: fakeCtx, botsStore: fakeStore });
  t.after(offSync);
  listeners.get('agent/created')({ agent: { id: 'child-sub-1', session: childSess } });
  assert.equal(setCalls.length, 0);

  // 3. session-runtime sets rightbar:'none' and retains entry.worktreeId even when custom prompt is supplied
  const h = makeBotTestHarness(t);
  const validRepo = path.join(h.root, 'valid-repo');
  fs.mkdirSync(validRepo, { recursive: true });
  const createdSpecs = [];
  const promptedSpecs = [];
  const sessionRt = createSessionRuntime({
    ctx: h.ctx,
    dshHome: h.dshHome,
    botsStore: h.runtime.botsStore,
    itemsStore: h.runtime.itemsStore,
    workStore: h.runtime.workStore,
    eventBus: h.runtime.eventBus,
    getController: () => ({
      list: async () => [],
      create: async (spec) => { createdSpecs.push(spec); return { sessionId: spec.sessionId }; },
      prompt: async (spec) => { promptedSpecs.push(spec); },
    }),
  });
  const res = await sessionRt.takeOverWorkspace(h.bot.id, {
    cwd: validRepo,
    prompt: 'Please audit CI failures.',
  });
  assert.equal(res.ok, true);
  assert.equal(createdSpecs[0].presentation.rightbar, 'none');
  const promptText = promptedSpecs[0].content[0].text;
  assert.equal(promptText.includes(fs.realpathSync.native(validRepo)), true);
  assert.equal(promptText.includes('Please audit CI failures.'), true);
});

test('createHarnessApprovalConfirmationProvider: inline approval with explicitConfirm + redacted audit + non-turn/always fallback + showSecret', async (t) => {
  const dir = makeTempDir(t, 'dsh-harness-confirm-');
  const auditPath = path.join(dir, 'logs', 'confirm-audit.jsonl');
  const approvalCalls = [];
  const fallbackConfirmCalls = [];
  const fallbackSecretCalls = [];

  const approvalSvc = {
    async request(req) {
      approvalCalls.push(req);
      if (req.toolName === 'bot_tools_manage') return 'rejected';
      return 'allowed-once';
    },
  };
  const fallbackProvider = {
    confirm: async (req) => { fallbackConfirmCalls.push(req); return { ok: true, via: 'desktop-fallback' }; },
    showSecret: async (req) => { fallbackSecretCalls.push(req); return { ok: true, via: 'desktop-secret' }; },
  };
  const hostCtx = { get: (k) => (k === 'approval' ? approvalSvc : null) };
  const provider = createHarnessApprovalConfirmationProvider({
    ctx: hostCtx,
    fallbackProvider,
    auditLogPath: auditPath,
  });

  const openTurnAgent = {
    id: 'sess-bot-1',
    ctx: hostCtx,
    session: {
      id: 'sess-bot-1',
      header: { cwd: '/repo/demo' },
      snapshotEvents: () => [
        { seq: 1, type: 'turn/start', data: {} },
        { seq: 2, type: 'user/message', data: { source: { kind: 'user' } } },
      ],
    },
  };

  // 1. Open-turn interactive confirmation uses Harness inline approval with explicitConfirm: true and writes redacted audit
  const okDecision = await provider.confirm({
    tool: 'bot_reply',
    action: 'reply',
    effect: 'external',
    summary: 'Send reply with token sk-1234567890abcdef1234567890',
    details: 'Channel: feishu\nAuthorization: Bearer supersecrettoken123456',
  }, { exec: { agent: openTurnAgent, callId: 'call-inline-1' } });
  assert.equal(okDecision.ok, true);
  assert.equal(okDecision.via, 'harness-approval');
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].explicitConfirm, true);
  assert.equal(approvalCalls[0].callId, 'call-inline-1');
  assert.equal(approvalCalls[0].details.cwd, '/repo/demo');
  assert.ok(Array.isArray(approvalCalls[0].details.fields));

  const auditRaw = fs.readFileSync(auditPath, 'utf8');
  assert.equal(auditRaw.includes('sk-1234567890abcdef1234567890'), false, 'API key must be redacted in confirm-audit.jsonl');
  assert.equal(auditRaw.includes('supersecrettoken123456'), false, 'Bearer token must be redacted in confirm-audit.jsonl');
  assert.match(auditRaw, /\[REDACTED\]/);

  // 2. Rejection fails closed
  const rejDecision = await provider.confirm({
    tool: 'bot_tools_manage', action: 'add', effect: 'code', summary: 'Add MCP',
  }, { exec: { agent: openTurnAgent, callId: 'call-inline-2' } });
  assert.equal(rejDecision.ok, false);
  assert.equal(rejDecision.declined, true);

  // 3. Non-turn closed session falls back to /desktop/confirm
  const closedAgent = {
    ...openTurnAgent,
    session: {
      id: 'sess-closed',
      snapshotEvents: () => [{ seq: 1, type: 'turn/start', data: {} }, { seq: 2, type: 'turn/end', data: {} }],
    },
  };
  const nonTurnRes = await provider.confirm({ tool: 'bot_reply', action: 'reply' }, { exec: { agent: closedAgent } });
  assert.equal(nonTurnRes.via, 'desktop-fallback');
  assert.equal(fallbackConfirmCalls.length, 1);

  // 4. allowAlways request falls back to /desktop/confirm
  const alwaysRes = await provider.confirm({ tool: 'bot_tools_manage', action: 'add', allowAlways: true }, { exec: { agent: openTurnAgent } });
  assert.equal(alwaysRes.via, 'desktop-fallback');
  assert.equal(fallbackConfirmCalls.length, 2);

  // 5. showSecret stays on /desktop/show-secret fallback
  const secRes = await provider.showSecret({ title: 'API Key', secret: 'xyz' });
  assert.equal(secRes.via, 'desktop-secret');
  assert.equal(fallbackSecretCalls.length, 1);
});

test('Orca templates and workspace-hygiene skill instruct bot_list_workspaces + bot_delegate', () => {
  const byId = new Map([...BOT_TEMPLATES_CODING, ...BOT_TEMPLATES_PERSONAL].map((tpl) => [tpl.id, tpl]));
  for (const id of ['unreviewed-work', 'workspace-cleanup', 'standup']) {
    const prompt = byId.get(id)?.schedules?.[0]?.prompt ?? '';
    assert.match(prompt, /bot_list_workspaces/, `${id} template must reference bot_list_workspaces`);
    assert.match(prompt, /bot_delegate/, `${id} template must reference bot_delegate`);
  }
  const hygiene = BOT_BUILTIN_SKILLS_PART_B['workspace-hygiene'] ?? '';
  assert.match(hygiene, /bot_list_workspaces/);
  assert.match(hygiene, /bot_delegate/);
});

test('createBotsRuntime wires createHarnessApprovalConfirmationProvider so interactive bot tool actions invoke ctx.approval.request while preserving Cloud ALS and teardown', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wired-confirm-'));
  let rt = null;
  t.after(() => {
    try {
      rt?.close?.();
    } finally {
      removeTempDirSync(root);
    }
  });
  const dshHome = path.join(root, 'home');
  const approvalCalls = [];
  const approvalSvc = {
    async request(req) {
      approvalCalls.push(req);
      return 'allowed-once';
    },
  };
  const hostCtx = {
    get: (k) => (k === 'approval' ? approvalSvc : null),
    on: () => () => {},
  };

  rt = createBotsRuntime({
    ctx: hostCtx,
    dshHome,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });

  assert.equal(getConfirmationProvider().kind, 'harness-approval');
  const created = await rt.botsService.createBot({ name: 'ApprovalBot', skipKickoff: true });
  const bot = created.bot;
  const homeSid = 'bot-home-approval-1';
  rt.botsStore.updateBot(bot.id, { chatSessionId: homeSid });
  rt.botsStore.upsertChat({ sessionId: homeSid, botId: bot.id, kind: 'home', origin: 'home', title: 'Home Chat' });

  const openTurnExec = {
    callId: 'call-wired-1',
    agent: {
      id: homeSid,
      ctx: hostCtx,
      session: {
        id: homeSid,
        header: { agentPreset: BOT_PRESET_ID, cwd: bot.homePath },
        snapshotEvents: () => [
          { seq: 1, type: 'turn/start', data: {} },
          { seq: 2, type: 'user/message', data: { source: { kind: 'user' } } },
        ],
      },
    },
  };

  // Interactive desktop bot tool action (no injected confirmAction!) goes through wired Harness inline approval!
  const sentMessages = [];
  const tools = new Map(buildBotToolDefinitions(() => rt, {
    imOutboundBridge: {
      async sendText(msg) { sentMessages.push(msg); return { ok: true, delivered: true, messageId: 'm-1' }; },
    },
  }).map((d) => [d.name, d]));
  const replyTool = tools.get('bot_reply');
  assert.ok(replyTool);

  const replyRes = await replyTool.execute({
    text: 'Ship status update with token sk-secretvalue1234567890abcdef',
    channel: 'feishu',
  }, openTurnExec);
  assert.equal(replyRes.ok, true, replyRes.detail);
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].explicitConfirm, true);
  assert.equal(approvalCalls[0].callId, 'call-wired-1');
  assert.equal(approvalCalls[0].toolName, 'bot_reply');
  assert.equal(approvalCalls[0].details.cwd, bot.homePath);
  assert.ok(approvalCalls[0].details.summary);
  assert.ok(Array.isArray(approvalCalls[0].details.fields) && approvalCalls[0].details.fields.length > 0);
  assert.equal(sentMessages.length, 1);

  // Redacted audit record written to <dshHome>/logs/confirm-audit.jsonl
  const auditFile = path.join(dshHome, 'logs', 'confirm-audit.jsonl');
  const auditText = fs.readFileSync(auditFile, 'utf8');
  assert.equal(auditText.includes('sk-secretvalue1234567890abcdef'), false);

  // Cloud ALS withConfirmationProvider STILL takes precedence over wired Harness approval provider!
  const cloudQueued = [];
  const cloudProvider = createCloudConfirmationProvider({
    enqueueNeedsYou: async (req) => {
      cloudQueued.push(req);
      return { ok: false, declined: true };
    },
  });
  await withConfirmationProvider(cloudProvider, async () => {
    assert.equal(getConfirmationProvider().kind, 'cloud');
    const cloudDeclined = await replyTool.execute({ text: 'Cloud turn', channel: 'feishu' }, openTurnExec);
    assert.equal(cloudDeclined.ok, false);
  });
  assert.equal(cloudQueued.length, 1);
  assert.equal(approvalCalls.length, 1);

  // Closing runtime restores confirmation provider back to default desktop provider cleanly!
  rt.close();
  assert.equal(getConfirmationProvider().kind, 'desktop');
});

/**
 * Strict Cordis Context Proxy double that throws `cannot get property "<prop>" without inject`
 * on any uninjected property read (mirroring real `@deepseek-ai/cordis` `ReflectService.handler`)
 * and records every unauthorized property access attempt.
 */
function createStrictCordisProxy({
  services = new Map(),
  declared = ['systemPrompt', 'connection', 'webServer'],
  brandCordis = true,
} = {}) {
  const listeners = new Map();
  const unauthorizedReads = [];
  const allowed = new Set(['get', 'on', 'once', 'emit', 'effect', 'provide', 'inject', 'logger', ...declared]);
  const target = {
    ...(brandCordis ? { [Symbol.for('cordis.is')]: true } : {}),
    get(key) {
      return services.get(key);
    },
    on(event, fn) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return () => listeners.get(event)?.delete(fn);
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    logger: { warn: () => {}, error: () => {}, info: () => {} },
  };
  for (const key of declared) {
    if (services.has(key)) target[key] = services.get(key);
  }
  const proxy = new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === 'symbol' || prop === 'then' || prop === 'prototype') {
        return Reflect.get(t, prop, receiver);
      }
      if (allowed.has(prop)) {
        return Reflect.get(t, prop, receiver);
      }
      unauthorizedReads.push(String(prop));
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
  });
  return { ctx: proxy, unauthorizedReads };
}

test('strict throwing Cordis Proxy: listBindableWorkspaces, bots.projects.list, bot_list_workspaces, bot_delegate, confirmation-provider, permission-sync & prompt/guard never read uninjected properties', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-strict-cordis-proxy-'));
  let rt = null;
  t.after(() => {
    try {
      rt?.close?.();
    } finally {
      removeTempDirSync(root);
    }
  });
  const dshHome = path.join(root, 'home');
  const wisleDir = path.join(root, 'Wisle');
  fs.mkdirSync(path.join(wisleDir, '.git'), { recursive: true });

  const workspaces = [
    { id: 'ws-wisle', name: 'Wisle', path: wisleDir, updatedAt: '2026-12-20T10:00:00Z', sessionCount: 3 },
  ];
  const startCalls = [];
  const approvalCalls = [];
  const services = new Map([
    ['workspaceRegistry', { list: () => workspaces, get: (id) => workspaces.find((w) => w.id === id) ?? null }],
    ['subagents', {
      providers: () => [{ name: 'spawn', local: true, continuable: true }],
      async startActivation(spec) {
        startCalls.push(spec);
        return { childId: 'strict-child-1', name: 'strict-worker-1', result: Promise.resolve({ stopReason: 'completed' }) };
      },
    }],
    ['approval', {
      async request(req) {
        approvalCalls.push(req);
        return 'allowed-once';
      },
    }],
    ['systemPrompt', { section: () => () => {}, context: () => () => {} }],
  ]);

  // Verify both branded (real Cordis symbol) AND unbranded strict throwing Proxies.
  for (const brandCordis of [true, false]) {
    const { ctx: strictCtx, unauthorizedReads } = createStrictCordisProxy({ services, brandCordis });
    assert.throws(() => strictCtx.ctx, /cannot get property "ctx" without inject/);
    assert.throws(() => strictCtx.dshHome, /cannot get property "dshHome" without inject/);
    assert.throws(() => strictCtx.workspaceRegistry, /cannot get property "workspaceRegistry" without inject/);
    unauthorizedReads.length = 0;

    // P0-C: Direct service-projects calls with bare Cordis Context Proxy.
    const listed = await listBindableWorkspaces(strictCtx, { dshHome });
    assert.equal(listed.workspaces.length, 1);
    assert.equal(listed.workspaces[0].id, 'ws-wisle');
    assert.equal(listed.workspaces[0].title, 'Wisle');
    assert.equal(listed.projects.length, 1);

    const regSync = listRegisteredWorkspacesSync(strictCtx, { dshHome });
    assert.equal(regSync.length, 1);
    assert.equal(regSync[0].sessionCount, 3);

    const bound = resolveBoundWorkspaceContext(strictCtx, 'ws-wisle', { dshHome });
    assert.equal(bound?.status, 'bound');
    assert.equal(bound?.title, 'Wisle');
    assert.equal(resolveDefaultLocalBoundCwd(strictCtx, 'ws-wisle', { dshHome }), fs.realpathSync.native(wisleDir));
    assert.deepEqual(unauthorizedReads, [], `Expected zero unauthorized Proxy reads (brandCordis=${brandCordis})`);
  }

  // Full BotsRuntime + bots.projects.list RPC + bot_list_workspaces + bot_delegate + confirmation-provider.
  const { ctx: hostCtx, unauthorizedReads } = createStrictCordisProxy({ services, brandCordis: true });
  const { ctx: emptyAgentCtx, unauthorizedReads: agentUnauthorized } = createStrictCordisProxy({
    services: new Map(),
    declared: [],
    brandCordis: true,
  });

  rt = createBotsRuntime({
    ctx: hostCtx,
    dshHome,
    allowLegacyMigration: false,
    enableSchedulers: false,
    enableFolderWatcher: false,
    autoRecovery: false,
    _skipImActionBinding: true,
    installAgentPermissionSync: false,
  });

  const { bot } = await rt.botsService.createBot({ name: 'StrictProxyBot', projectId: 'ws-wisle', skipKickoff: true });
  const homeSid = 'bot-home-strict-1';
  rt.botsStore.updateBot(bot.id, { chatSessionId: homeSid });
  rt.botsStore.upsertChat({ sessionId: homeSid, botId: bot.id, kind: 'home', origin: 'home', title: 'Home Chat' });
  const rpc = buildRpcDispatchTable(rt);

  // 1. bots.projects.list RPC returns Wisle cleanly on a real-like Cordis Proxy.
  const rpcProjects = await rpc['bots.projects.list']({});
  assert.equal(rpcProjects.workspaces.length, 1);
  assert.equal(rpcProjects.workspaces[0].id, 'ws-wisle');
  assert.equal(rpcProjects.workspaces[0].title, 'Wisle');

  // 2. bot_list_workspaces and bot_delegate succeed when parentAgent.ctx lacks services and hostCtx is strict Proxy.
  const tools = new Map(buildBotToolDefinitions(() => rt).map((d) => [d.name, d]));
  const openTurnExec = {
    callId: 'call-strict-1',
    agent: {
      id: homeSid,
      ctx: emptyAgentCtx,
      session: {
        id: homeSid,
        header: { agentPreset: BOT_PRESET_ID, cwd: bot.homePath },
        snapshotEvents: () => [
          { seq: 1, type: 'turn/start', data: {} },
          { seq: 2, type: 'user/message', data: { source: { kind: 'user' } } },
        ],
      },
    },
  };

  const wsToolRes = await tools.get('bot_list_workspaces').execute({}, openTurnExec);
  assert.equal(wsToolRes.ok, true, wsToolRes.detail);
  const wsPayload = JSON.parse(wsToolRes.detail);
  assert.equal(wsPayload.workspaces.some((w) => w.title === 'Wisle'), true);

  const delToolRes = await tools.get('bot_delegate').execute({
    description: 'Inspect Wisle repo',
    prompt: 'Check status of Wisle',
    workspace: 'ws-wisle',
    mode: 'read-only',
  }, openTurnExec);
  assert.equal(delToolRes.ok, true, delToolRes.detail);
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].environment.cwd, fs.realpathSync.native(wisleDir));

  // Missing subagents on BOTH strict Proxies degrades gracefully instead of throwing without inject.
  const { ctx: noSubCtx, unauthorizedReads: noSubReads } = createStrictCordisProxy({
    services: new Map([['workspaceRegistry', services.get('workspaceRegistry')]]),
    declared: [],
    brandCordis: true,
  });
  const noSubRt = { ...rt, ctx: noSubCtx };
  const noSubTools = new Map(buildBotToolDefinitions(() => noSubRt).map((d) => [d.name, d]));
  const noSubRes = await noSubTools.get('bot_delegate').execute({
    description: 'No subagents',
    prompt: 'Try delegating without subagents',
    workspace: 'ws-wisle',
    mode: 'read-only',
  }, openTurnExec);
  assert.equal(noSubRes.ok, false);
  assert.match(noSubRes.detail, /subagents_unavailable/);
  assert.deepEqual(noSubReads, []);

  // 3. confirmation-provider: agent.ctx without approval falls back to hostCtx.get('approval'),
  //    and when both lack approval falls back cleanly to fallbackProvider without throwing.
  const providerWithHost = createHarnessApprovalConfirmationProvider({ ctx: hostCtx, dshHome });
  const confirmOk = await providerWithHost.confirm(
    { tool: 'bot_reply', action: 'send', effect: 'external', summary: 'Send update' },
    { exec: openTurnExec },
  );
  assert.equal(confirmOk.ok, true);
  assert.equal(approvalCalls.length, 1);

  let fallbackCalled = 0;
  const providerWithoutApproval = createHarnessApprovalConfirmationProvider({
    ctx: emptyAgentCtx,
    dshHome,
    fallbackProvider: {
      async confirm() {
        fallbackCalled += 1;
        return { ok: true, via: 'fallback' };
      },
    },
  });
  const confirmFallback = await providerWithoutApproval.confirm(
    { tool: 'bot_reply', action: 'send', effect: 'external', summary: 'Fallback check' },
    { exec: openTurnExec },
  );
  assert.equal(confirmFallback.ok, true);
  assert.equal(confirmFallback.via, 'fallback');
  assert.equal(fallbackCalled, 1);

  // 4. permission-sync, preset resolution, prompt-engine, and tool guard with absent optional services.
  const perm = resolveEffectiveBotPermission(bot, hostCtx);
  assert.equal(perm.harnessPreset, 'workspace-write');
  assert.equal(applySessionPermissionPreset({ ctx: hostCtx, sessionId: homeSid, mode: 'read-only' }).applied, false);
  assert.equal(resolveLiveAgentPreset(emptyAgentCtx, hostCtx), null);
  assert.equal(resolveBotForSession(rt, openTurnExec, hostCtx)?.bot?.id, bot.id);
  assert.equal(evaluateBotToolGuard(rt, { ...openTurnExec, name: 'bot_list_workspaces', arguments: {} }), undefined);
  const disposeHooks = installBotPromptAndTurnHooks(hostCtx, rt);
  disposeHooks();
  assert.equal(typeof formatKnownWorkspacesSection(rt, bot), 'string');

  assert.deepEqual(unauthorizedReads, [], 'hostCtx strict Proxy must never experience uninjected property reads');
  assert.deepEqual(agentUnauthorized, [], 'agentCtx strict Proxy must never experience uninjected property reads');
});
