import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openBotsDatabase } from '../lib/bots/db.js';
import { createItemsStore } from '../lib/bots/items-store.js';
import { createWorkStore } from '../lib/bots/work-store.js';
import { createWorktreeRunner } from '../lib/bots/worktree-runner.js';
import { buildBotToolDefinitions, setActiveBotsRuntime, BOTS_RUNTIME_BRIDGE_SYMBOL } from '../lib/bots/bot-tools-registry.js';
import { ACP_DELEGATION_BRIDGE_SYMBOL, listAcpCodingWorkers } from '../lib/bots/acp-worker-bridge.js';
import { applyBotFieldPatch } from '../lib/bots/service-helpers.js';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-acp-wt-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@wisle.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Wisle Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeTestHarness({ permissionMode = 'workspace-write', defaultWorkerAgent = null, acpBridge = null, confirmAction, useRealConfirm = false } = {}) {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-acp-dsh-home-'));
  const dbHandle = openBotsDatabase({ dshHome });
  const { db, bots: botsStore } = dbHandle;
  const itemsStore = createItemsStore(db, { dshHome, botsStore });
  const workStore = createWorkStore(db);
  const botId = 'bot-release';
  const sessionId = 'sess-home-release';
  const folder = 'release-bot';
  fs.mkdirSync(path.join(dshHome, 'data', 'bots', folder), { recursive: true });
  botsStore.insertBot({
    id: botId,
    folder,
    name: 'Release Bot',
    chatSessionId: sessionId,
    permissionMode,
    defaultWorkerAgent,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  botsStore.upsertChat({
    sessionId,
    botId,
    kind: 'home',
    origin: 'app',
    title: 'Home',
  });

  const metaRoot = path.join(dshHome, 'bots', '_meta');
  fs.mkdirSync(metaRoot, { recursive: true });
  const worktreeRunner = createWorktreeRunner({ metaRoot, workStore });
  const emitted = [];
  const runtime = {
    dshHome,
    dbHandle,
    db,
    botsStore,
    itemsStore,
    workStore,
    worktreeRunner,
    acpBridge,
    eventBus: { emit: (ev) => emitted.push(ev) },
    sessionRuntime: {
      startSideChat: async () => ({ ok: true, sessionId: 'side-native-1' }),
      runSingleTurn: async () => ({ ok: true, reply: 'native done' }),
    },
  };

  const confirmCalls = [];
  const toolOptions = { worktreeRunner };
  if (!useRealConfirm) {
    toolOptions.confirmAction = async (req, signal, exec) => {
      confirmCalls.push(req);
      return confirmAction ? confirmAction(req, signal, exec) : { ok: true };
    };
  }
  const tools = buildBotToolDefinitions(() => runtime, toolOptions);
  const workStart = tools.find((t) => t.name === 'bot_work_start');
  assert.ok(workStart, 'bot_work_start tool should be registered');

  return {
    dshHome,
    runtime,
    botId,
    sessionId,
    workStart,
    confirmCalls,
    cleanup() {
      try { dbHandle.close(); } catch { /* ignore */ }
      fs.rmSync(dshHome, { recursive: true, force: true });
    },
  };
}

test('bot_work_start dispatches ACP worker inside detached Git worktree with isolation="shared", runs verifyCmd, records item outcome, and honors keepWorktree', async () => {
  const repoDir = makeTempGitRepo();
  const delegateCalls = [];
  const acpBridge = {
    listDelegationAgents: () => [
      { id: 'claude-code', name: 'Claude Code', defaultModel: 'claude-sonnet-4', models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }] },
    ],
    getAgentById: (id) => (id === 'claude-code' ? { id: 'claude-code', name: 'Claude Code', enabled: true, allowAsSubagent: true } : null),
    delegate: async (args) => {
      delegateCalls.push(args);
      // Simulate ACP agent editing a file inside the prepared worktree
      fs.writeFileSync(path.join(args.cwd, 'CHANGELOG.md'), 'v1.0.1\n', 'utf8');
      return {
        taskId: 'acp-task-1',
        childId: 'acp-child-1',
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: 'Updated CHANGELOG.md' }],
        }),
      };
    },
  };

  const harness = makeTestHarness({ acpBridge });
  try {
    const added = harness.runtime.itemsStore.add({
      ownerBotId: harness.botId,
      chatId: harness.sessionId,
      source: { kind: 'home', chatId: harness.sessionId },
      title: 'Release v1.0.1',
    }, { kind: 'bot', botId: harness.botId, chatId: harness.sessionId });

    const res = await harness.workStart.execute({
      cwd: repoDir,
      prompt: 'Update CHANGELOG.md for v1.0.1',
      workerAgent: 'claude-code',
      workerModel: 'claude-sonnet-4',
      verifyCmd: 'node --version',
      itemUid: added.item.uid,
      keepWorktree: true,
      awaitCompletion: true,
    }, { sessionId: harness.sessionId });

    assert.equal(res.ok, true, res.detail);
    const parsed = JSON.parse(res.detail);
    assert.equal(parsed.workerRuntime, 'acp');
    assert.equal(parsed.workerAgent, 'claude-code');
    assert.equal(parsed.workerAgentName, 'Claude Code');
    assert.equal(parsed.workerModel, 'claude-sonnet-4');
    assert.equal(parsed.isolatedWorktree, true);
    assert.equal(parsed.passed, true);
    assert.equal(parsed.exitCode, 0);
    assert.equal(parsed.worktreeRetained, true);
    assert.ok(parsed.worktreePath && fs.existsSync(parsed.worktreePath));

    // Confirm no double worktree creation: ACP delegation receives isolation: 'shared' and the prepared worktree cwd
    assert.equal(delegateCalls.length, 1);
    assert.equal(delegateCalls[0].agent, 'claude-code');
    assert.equal(delegateCalls[0].model, 'claude-sonnet-4');
    assert.equal(delegateCalls[0].isolation, 'shared');
    assert.equal(delegateCalls[0].cwd, parsed.cwd);
    assert.notEqual(delegateCalls[0].cwd, repoDir);
    assert.equal(fs.existsSync(path.join(repoDir, 'CHANGELOG.md')), false);

    // Desktop confirmation displays ACP agent name, model, worktree mode, and verifyCmd
    assert.equal(harness.confirmCalls.length, 1);
    assert.match(harness.confirmCalls[0].summary, /Claude Code/);
    assert.match(harness.confirmCalls[0].details, /Claude Code/);
    assert.match(harness.confirmCalls[0].details, /claude-sonnet-4/);
    assert.match(harness.confirmCalls[0].details, /Worktree/i);
    assert.match(harness.confirmCalls[0].details, /node --version/);

    // Unsafe verifyCmd (node -e / shell chaining) is rejected before confirmation by #854 verify-command guard
    const unsafeVerify = await harness.workStart.execute({
      cwd: repoDir,
      prompt: 'Unsafe verify check',
      workerAgent: 'claude-code',
      verifyCmd: 'node -e "process.exit(0)"',
    }, { sessionId: harness.sessionId });
    assert.equal(unsafeVerify.ok, false);
    assert.equal(harness.confirmCalls.length, 1);

    // Outcome recorded in items-store.js
    const evs = harness.runtime.itemsStore.events(added.item.uid).events;
    assert.ok(evs.some((e) => JSON.stringify(e).includes('实证校验通过')));

    // Now test keepWorktree: false cleans up the worktree
    const resDiscard = await harness.workStart.execute({
      cwd: repoDir,
      prompt: 'Clean up test',
      workerAgent: 'claude-code',
      keepWorktree: false,
      awaitCompletion: true,
    }, { sessionId: harness.sessionId });
    assert.equal(resDiscard.ok, true);
    const parsedDiscard = JSON.parse(resDiscard.detail);
    assert.equal(parsedDiscard.worktreeRetained, false);
    assert.equal(fs.existsSync(parsedDiscard.cwd), false);
  } finally {
    harness.cleanup();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('bot_work_start blocks read-only bots, unattended pulses, and non-owner IM turns when targeting ACP workers', async () => {
  const repoDir = makeTempGitRepo();
  const acpBridge = {
    listDelegationAgents: () => [{ id: 'codex', name: 'Codex', defaultModel: 'gpt-5-codex', models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }] }],
    delegate: async () => { throw new Error('should not be called'); },
  };
  const roHarness = makeTestHarness({ permissionMode: 'read-only', acpBridge, useRealConfirm: true });
  const rwHarness = makeTestHarness({ permissionMode: 'workspace-write', acpBridge, useRealConfirm: true });
  try {
    const roRes = await roHarness.workStart.execute({
      cwd: repoDir,
      prompt: 'Try edit',
      workerAgent: 'codex',
    }, { sessionId: roHarness.sessionId });
    assert.equal(roRes.ok, false);
    assert.match(roRes.detail, /read-only/i);

    const pulseRes = await rwHarness.workStart.execute({
      cwd: repoDir,
      prompt: 'Pulse run',
      workerAgent: 'codex',
    }, { sessionId: rwHarness.sessionId, source: { kind: 'pulse' } });
    assert.equal(pulseRes.ok, false);

    const nonOwnerRes = await rwHarness.workStart.execute({
      cwd: repoDir,
      prompt: 'Non-owner IM run',
      workerAgent: 'codex',
    }, { sessionId: rwHarness.sessionId, source: { kind: 'im', isOwner: false } });
    assert.equal(nonOwnerRes.ok, false);
  } finally {
    roHarness.cleanup();
    rwHarness.cleanup();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('bot_work_start fails fast when dsh-acp is disabled or allowAsSubagent is false, and cleans up prepared worktree on post-confirm revocation', async () => {
  const repoDir = makeTempGitRepo();
  // 1. dsh-acp disabled (no bridge)
  const disabledHarness = makeTestHarness({ acpBridge: null });
  try {
    const res = await disabledHarness.workStart.execute({
      cwd: repoDir,
      prompt: 'Edit code',
      workerAgent: 'claude-code',
    }, { sessionId: disabledHarness.sessionId });
    assert.equal(res.ok, false);
    assert.match(res.detail, /dsh-acp is disabled/i);
  } finally {
    disabledHarness.cleanup();
  }

  // 2. Agent lacks allowAsSubagent
  const disallowedBridge = {
    listDelegationAgents: () => [],
    getAgentById: (id) => (id === 'claude-code' ? { id: 'claude-code', name: 'Claude Code', enabled: true, allowAsSubagent: false } : null),
    delegate: async () => { throw new Error('should not be called'); },
  };
  const disallowedHarness = makeTestHarness({ acpBridge: disallowedBridge });
  try {
    const res = await disallowedHarness.workStart.execute({
      cwd: repoDir,
      prompt: 'Edit code',
      workerAgent: 'claude-code',
    }, { sessionId: disallowedHarness.sessionId });
    assert.equal(res.ok, false);
    assert.match(res.detail, /allowAsSubagent/i);
  } finally {
    disallowedHarness.cleanup();
  }

  // 3. Agent revoked between confirmation and dispatch -> prepared worktree is cleaned up
  let allowNow = true;
  const revocableBridge = {
    listDelegationAgents: () => (allowNow ? [{ id: 'claude-code', name: 'Claude Code', defaultModel: 'default', models: [] }] : []),
    getAgentById: () => ({ id: 'claude-code', name: 'Claude Code', enabled: true, allowAsSubagent: allowNow }),
    delegate: async () => { throw new Error('should not be called'); },
  };
  const revokeHarness = makeTestHarness({
    acpBridge: revocableBridge,
    confirmAction: async () => {
      allowNow = false;
      return { ok: true };
    },
  });
  try {
    const res = await revokeHarness.workStart.execute({
      cwd: repoDir,
      prompt: 'Edit code',
      workerAgent: 'claude-code',
    }, { sessionId: revokeHarness.sessionId });
    assert.equal(res.ok, false);
    assert.match(res.detail, /allowAsSubagent/i);
    // Verify no leftover worktree directories remain under _meta/worktrees
    const wtRoot = path.join(revokeHarness.dshHome, 'bots', '_meta', 'worktrees');
    const remaining = fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot) : [];
    assert.equal(remaining.length, 0);
  } finally {
    revokeHarness.cleanup();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('defaultWorkerAgent persists across SQLite database reopen and listAcpCodingWorkers reads global bridge', () => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-acp-persist-'));
  const prevBridge = globalThis[ACP_DELEGATION_BRIDGE_SYMBOL];
  try {
    const db1 = openBotsDatabase({ dshHome });
    db1.bots.insertBot({
      id: 'bot-1',
      folder: 'bot-1',
      name: 'Release Bot',
      createdAt: 1000,
      updatedAt: 1000,
    });
    const patched = applyBotFieldPatch(db1.bots.getBot('bot-1'), { defaultWorkerAgent: 'claude-code', defaultWorkerModel: 'claude-sonnet-4' }, 2000);
    db1.bots.updateBot('bot-1', patched, 2000);
    db1.close();

    // Reopen fresh DB handle (simulating app restart)
    const db2 = openBotsDatabase({ dshHome });
    const reloaded = db2.bots.getBot('bot-1');
    assert.equal(reloaded.defaultWorkerAgent, 'claude-code');
    assert.equal(reloaded.defaultWorkerModel, 'claude-sonnet-4');
    db2.close();

    // Verify global bridge discovery
    globalThis[ACP_DELEGATION_BRIDGE_SYMBOL] = {
      listDelegationAgents: () => [{ id: 'codex', name: 'Codex', defaultModel: 'gpt-5-codex', models: [] }],
      delegate: async () => ({}),
    };
    const workers = listAcpCodingWorkers({});
    assert.equal(workers.length, 1);
    assert.equal(workers[0].id, 'codex');

    // Verify BOTS_RUNTIME_BRIDGE_SYMBOL mirror
    const fakeRt = { marker: true };
    setActiveBotsRuntime(fakeRt);
    assert.equal(globalThis[BOTS_RUNTIME_BRIDGE_SYMBOL](), fakeRt);
    setActiveBotsRuntime(null);
    assert.equal(globalThis[BOTS_RUNTIME_BRIDGE_SYMBOL], undefined);
  } finally {
    if (prevBridge !== undefined) globalThis[ACP_DELEGATION_BRIDGE_SYMBOL] = prevBridge;
    else delete globalThis[ACP_DELEGATION_BRIDGE_SYMBOL];
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});
