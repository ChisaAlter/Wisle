import test from 'node:test';
import assert from 'node:assert/strict';
import { createWhaleIsleMcp } from '../lib/mcp-server.js';
import { BOTS_RUNTIME_BRIDGE_SYMBOL } from '../lib/bot-delegate.js';

function makeMcpFixture({
  bots = [],
  runSingleTurn,
  startSideChat,
  subagents,
  confirmDecision = { ok: true },
  parentDepth = 0,
} = {}) {
  const followups = [];
  const confirmCalls = [];
  const agentsMap = new Map();

  let prevId = null;
  for (let i = 0; i <= parentDepth; i += 1) {
    const id = i === parentDepth ? 'lead-session' : `ancestor-${i}`;
    agentsMap.set(id, {
      id,
      session: {
        id,
        header: { cwd: process.cwd(), ...(prevId ? { parentSession: prevId } : {}) },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
      },
      followup: (msg) => followups.push(msg),
    });
    prevId = id;
  }

  const botsRuntime = {
    botsStore: {
      listBots: () => bots,
    },
    sessionRuntime: {
      startSideChat: startSideChat ?? (async (botId) => ({ ok: true, sessionId: `side-${botId}` })),
      runSingleTurn: runSingleTurn ?? (async (_sid, prompt) => ({ ok: true, reply: `Bot replied to: ${prompt}` })),
    },
  };

  const ctx = {
    get(name) {
      if (name === 'agents') return agentsMap;
      if (name === 'subagents') return subagents;
      return undefined;
    },
  };

  const mcp = createWhaleIsleMcp({
    ctx,
    listAgents: () => [],
    getBotsRuntime: () => botsRuntime,
    confirmBotDelegate: async (req) => {
      confirmCalls.push(req);
      return confirmDecision;
    },
  });

  const token = mcp.issueToken({ cwd: process.cwd(), agentName: 'Claude Lead' });
  const ac = new AbortController();
  mcp.bindSession(token, agentsMap.get('lead-session').session, ac.signal, 'acp-claude');
  const session = mcp.sessionFor(token);

  async function call(name, args = {}) {
    const res = await mcp.dispatch({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }, session);
    return res.body.result;
  }

  return { mcp, session, call, followups, confirmCalls };
}

test('bot_delegate is exposed in tools/list and action="list" returns registered Whale Bots and native availability', async () => {
  const { mcp, session, call } = makeMcpFixture({
    bots: [
      { id: 'bot-ops', name: 'Ops Bot', description: 'Tracks releases', paused: false, permissionMode: 'workspace-write', defaultWorkerAgent: 'claude-code' },
    ],
    subagents: {
      startActivation: async () => ({ childId: 'native-1' }),
    },
  });

  const listRes = await mcp.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, session);
  const names = listRes.body.result.tools.map((t) => t.name);
  assert.ok(names.includes('bot_delegate'), 'tools/list should include bot_delegate');

  const res = await call('bot_delegate', { action: 'list' });
  assert.notEqual(res.isError, true);
  assert.equal(res.structuredContent.whaleBotsAvailable, true);
  assert.equal(res.structuredContent.nativeSubagentAvailable, true);
  assert.equal(res.structuredContent.bots.length, 1);
  assert.equal(res.structuredContent.bots[0].id, 'bot-ops');
  assert.equal(res.structuredContent.bots[0].defaultWorkerAgent, 'claude-code');
});

test('bot_delegate invokes a Whale Bot with desktop confirmation and delivers completion output in wait and async wake modes', async () => {
  // Wait mode
  const waitFixture = makeMcpFixture({
    bots: [{ id: 'bot-mem', name: 'Memory Bot', chatSessionId: 'home-mem', paused: false }],
    runSingleTurn: async (_sid, prompt) => ({ ok: true, reply: `Reviewed: ${prompt}` }),
  });

  const waitRes = await waitFixture.call('bot_delegate', {
    target_kind: 'whale_bot',
    bot_id: 'Memory Bot',
    prompt: 'Review release checklist',
    mode: 'wait',
  });
  assert.notEqual(waitRes.isError, true);
  assert.equal(waitFixture.confirmCalls.length, 1);
  assert.match(waitFixture.confirmCalls[0].summary, /Memory Bot/);
  assert.equal(waitRes.structuredContent.status, 'completed');
  assert.equal(waitRes.structuredContent.reply, 'Reviewed: Review release checklist');

  // Async mode wakes parent via followup without polling
  let resolveTurn;
  const asyncFixture = makeMcpFixture({
    bots: [{ id: 'bot-mem', name: 'Memory Bot', chatSessionId: 'home-mem', paused: false }],
    runSingleTurn: () => new Promise((resolve) => { resolveTurn = resolve; }),
  });
  const asyncRes = await asyncFixture.call('bot_delegate', {
    target_kind: 'whale_bot',
    bot_id: 'bot-mem',
    prompt: 'Check IM channels',
    mode: 'async',
  });
  assert.notEqual(asyncRes.isError, true);
  assert.equal(asyncRes.structuredContent.status, 'running');
  assert.equal(asyncFixture.followups.length, 0);

  resolveTurn({ ok: true, reply: 'No urgent IM alerts.' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(asyncFixture.followups.length, 1);
  assert.match(asyncFixture.followups[0].content[0].text, /No urgent IM alerts/);

  // Declined desktop confirmation refuses fail-closed
  const declinedFixture = makeMcpFixture({
    bots: [{ id: 'bot-mem', name: 'Memory Bot', chatSessionId: 'home-mem', paused: false }],
    confirmDecision: { ok: false },
  });
  const declinedRes = await declinedFixture.call('bot_delegate', {
    target_kind: 'whale_bot',
    bot_id: 'bot-mem',
    prompt: 'Should be blocked',
  });
  assert.equal(declinedRes.isError, true);
});

test('bot_delegate spawns a native DSH teammate via host subagents service with delivery="parent"', async () => {
  const activations = [];
  const fixture = makeMcpFixture({
    subagents: {
      getProvider: (name) => (name === 'in-process' ? { name: 'in-process' } : null),
      resolveMaxDepth: () => 6,
      startActivation: async (req) => {
        activations.push(req);
        return {
          childId: 'native-child-1',
          name: req.name || 'reviewer',
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: 'Plan looks solid.' }],
          }),
        };
      },
    },
  });

  const asyncRes = await fixture.call('bot_delegate', {
    target_kind: 'native',
    name: 'reviewer',
    model: 'deepseek-reasoner',
    prompt: 'Review this architecture plan',
  });
  assert.notEqual(asyncRes.isError, true);
  assert.equal(fixture.confirmCalls.length, 1);
  assert.equal(activations.length, 1);
  assert.equal(activations[0].provider, 'in-process');
  assert.equal(activations[0].delivery, 'parent');
  assert.equal(activations[0].name, 'reviewer');
  assert.equal(activations[0].agentOptions.model, 'deepseek-reasoner');
  assert.equal(asyncRes.structuredContent.status, 'running');
  assert.equal(asyncRes.structuredContent.subagentId, 'native-child-1');

  const waitRes = await fixture.call('bot_delegate', {
    target_kind: 'native',
    name: 'reviewer',
    prompt: 'Wait for review',
    mode: 'wait',
  });
  assert.notEqual(waitRes.isError, true);
  assert.equal(waitRes.structuredContent.status, 'completed');
  assert.equal(waitRes.structuredContent.output, 'Plan looks solid.');
});

test('bot_delegate enforces depth <= 6 and cycle guards across cross-runtime chains', async () => {
  const fixture = makeMcpFixture({
    bots: [{ id: 'bot-a', name: 'Bot A', chatSessionId: 'home-a', paused: false }],
    parentDepth: 6,
  });

  // Parent already at depth 6 -> nextDepth = 7 > 6 -> rejected
  const depthRes = await fixture.call('bot_delegate', {
    target_kind: 'whale_bot',
    bot_id: 'bot-a',
    prompt: 'Too deep',
  });
  assert.equal(depthRes.isError, true);
  assert.match(depthRes.content[0].text, /depth_exceeded/);
  assert.equal(fixture.confirmCalls.length, 0);

  // Cycle detection via chain
  const cycleFixture = makeMcpFixture({
    bots: [{ id: 'bot-a', name: 'Bot A', chatSessionId: 'home-a', paused: false }],
  });
  const cycleRes = await cycleFixture.call('bot_delegate', {
    target_kind: 'whale_bot',
    bot_id: 'bot-a',
    prompt: 'Recursive loop',
    chain: ['lead-session', 'bot:bot-a'],
  });
  assert.equal(cycleRes.isError, true);
  assert.match(cycleRes.content[0].text, /loop_detected/);
  assert.equal(cycleFixture.confirmCalls.length, 0);

  // Also verify globalThis[BOTS_RUNTIME_BRIDGE_SYMBOL] discovery fallback
  const prev = globalThis[BOTS_RUNTIME_BRIDGE_SYMBOL];
  try {
    globalThis[BOTS_RUNTIME_BRIDGE_SYMBOL] = () => ({
      botsStore: { listBots: () => [{ id: 'bot-global', name: 'Global Bot', paused: false }] },
    });
    const mcp = createWhaleIsleMcp({ ctx: {}, listAgents: () => [] });
    const tok = mcp.issueToken({ cwd: process.cwd(), agentName: 'Lead' });
    const sess = mcp.sessionFor(tok);
    const listRes = await mcp.dispatch({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'bot_delegate', arguments: { action: 'list' } },
    }, sess);
    assert.equal(listRes.body.result.structuredContent.bots[0].id, 'bot-global');
  } finally {
    if (prev !== undefined) globalThis[BOTS_RUNTIME_BRIDGE_SYMBOL] = prev;
    else delete globalThis[BOTS_RUNTIME_BRIDGE_SYMBOL];
  }
});
