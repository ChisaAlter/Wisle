import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HarnessApprovalQueue,
  harnessApprovalDecision,
  harnessApprovalText,
  validHarnessApproval,
} from '../src/channels/shared/harness-approval.mjs';

function makeApprovalInteraction({
  approvalId = 'apr-1',
  sessionId = 'sess-1',
  callId = 'call-1',
  toolName = 'shell_exec',
  args = { cmd: 'ls -la' },
  reason = 'Inspect directory',
  recovered = false,
  respond = async () => {},
} = {}) {
  return {
    kind: 'approval',
    rpcId: 'rpc-1',
    sessionId,
    recovered,
    payload: {
      type: 'approval/requested',
      sessionId,
      approvalId,
      callId,
      toolName,
      reason,
    },
    toolCall: {
      callId,
      name: toolName,
      arguments: args,
    },
    respond,
  };
}

test('harnessApprovalDecision, validHarnessApproval, and harnessApprovalText enforce strict parsing and argument length caps', () => {
  // Decision parsing
  assert.equal(harnessApprovalDecision('批准'), 'allowed-once');
  assert.equal(harnessApprovalDecision(' 同意 '), 'allowed-once');
  assert.equal(harnessApprovalDecision('YES'), 'allowed-once');
  assert.equal(harnessApprovalDecision('拒绝'), 'rejected');
  assert.equal(harnessApprovalDecision('不同意'), 'rejected');
  assert.equal(harnessApprovalDecision(' no '), 'rejected');
  assert.equal(harnessApprovalDecision('maybe yes'), null);
  assert.equal(harnessApprovalDecision(''), null);
  assert.equal(harnessApprovalDecision(null), null);

  // Payload validation
  const validPayload = {
    type: 'approval/requested',
    sessionId: 's-1',
    approvalId: 'a-1',
    toolName: 'bash',
    callId: 'c-1',
    reason: 'Run tests',
  };
  assert.equal(validHarnessApproval(validPayload), true);
  assert.equal(validHarnessApproval({ ...validPayload, type: 'other' }), false);
  assert.equal(validHarnessApproval({ ...validPayload, sessionId: '   ' }), false);
  assert.equal(validHarnessApproval({ ...validPayload, approvalId: '' }), false);
  assert.equal(validHarnessApproval({ ...validPayload, toolName: '' }), false);
  assert.equal(validHarnessApproval({ ...validPayload, callId: '   ' }), false);
  assert.equal(validHarnessApproval({ ...validPayload, reason: 123 }), false);

  // Text formatting + requiresMention + maxArgumentsLength cap
  const okText = harnessApprovalText(validPayload, {
    toolCall: { callId: 'c-1', name: 'bash', arguments: '{"cmd":"pwd"}' },
    requiresMention: true,
    maxArgumentsLength: 200,
  });
  assert.ok(okText);
  assert.match(okText, /bash/);
  assert.match(okText, /"cmd": "pwd"/);
  assert.match(okText, /@机器人/);

  // Mismatched callId or tool name -> null
  assert.equal(harnessApprovalText(validPayload, {
    toolCall: { callId: 'wrong-call', name: 'bash', arguments: '{}' },
  }), null);
  assert.equal(harnessApprovalText(validPayload, {
    toolCall: { callId: 'c-1', name: 'other_tool', arguments: '{}' },
  }), null);

  // Argument length exceeding cap -> null
  assert.equal(harnessApprovalText(validPayload, {
    toolCall: { callId: 'c-1', name: 'bash', arguments: { data: 'x'.repeat(100) } },
    maxArgumentsLength: 40,
  }), null);
});

test('HarnessApprovalQueue enforces question precedence over sibling approvals and actor/mention guards', async () => {
  const responses = [];
  const sent = [];
  const queue = new HarnessApprovalQueue({
    label: 'TestIM',
    logger: { warn: () => {}, error: () => {} },
  });

  await queue.handleRequested(
    makeApprovalInteraction({
      approvalId: 'apr-q1',
      respond: async (res) => responses.push(res),
    }),
    {
      key: 'chat-1',
      actor: 'user-owner',
      requiresMention: true,
      send: async (msg) => sent.push(msg),
    },
  );
  assert.equal(queue.hasPending('chat-1'), true);
  assert.equal(sent.length, 1);

  // 1. Live question without questionCompletion outranks sibling approval -> claimReply returns null
  const blockedByQuestion = queue.claimReply({
    key: 'chat-1',
    actor: 'user-owner',
    text: 'yes',
    addressed: true,
    hasPendingQuestion: true,
    send: async (msg) => sent.push(msg),
  });
  assert.equal(blockedByQuestion, null);
  assert.equal(responses.length, 0);

  // 2. Deferred by questionCompletion while question remains pending -> prompts user to finish question first
  let resolveQuestion;
  const questionCompletion = new Promise((resolve) => { resolveQuestion = resolve; });
  const deferredClaim = queue.claimReply({
    key: 'chat-1',
    actor: 'user-owner',
    text: 'yes',
    addressed: true,
    hasPendingQuestion: true,
    questionCompletion,
    isQuestionPending: () => true,
    send: async (msg) => sent.push(msg),
  });
  assert.ok(deferredClaim);
  const deferredPromise = deferredClaim.process();
  resolveQuestion();
  await deferredPromise;
  assert.equal(responses.length, 0);
  assert.match(sent.at(-1), /请先完成当前问题/);

  // 3. Wrong actor or unmentioned group reply cannot authorize the approval
  const wrongActor = queue.claimReply({
    key: 'chat-1',
    actor: 'user-stranger',
    text: 'yes',
    addressed: true,
    send: async (msg) => sent.push(msg),
  });
  await wrongActor.process();
  assert.equal(responses.length, 0);
  assert.match(sent.at(-1), /只有发起当前任务的用户/);

  const unmentioned = queue.claimReply({
    key: 'chat-1',
    actor: 'user-owner',
    text: 'yes',
    addressed: false,
    send: async (msg) => sent.push(msg),
  });
  await unmentioned.process();
  assert.equal(responses.length, 0);

  // 4. Ambiguous reply re-prompts without submitting
  const ambiguous = queue.claimReply({
    key: 'chat-1',
    actor: 'user-owner',
    text: 'ok sure',
    addressed: true,
    send: async (msg) => sent.push(msg),
  });
  await ambiguous.process();
  assert.equal(responses.length, 0);

  // 5. Valid owner reply submits allowed-once and clears pending state
  const approve = queue.claimReply({
    key: 'chat-1',
    actor: 'user-owner',
    text: '批准',
    addressed: true,
    send: async (msg) => sent.push(msg),
  });
  await approve.process();
  assert.equal(responses.length, 1);
  assert.equal(responses[0].value.outcome, 'allowed-once');
  assert.equal(queue.hasPending('chat-1'), false);

  // 6. Late decision on recently resolved route receives already-resolved notice
  const late = queue.claimReply({
    key: 'chat-1',
    actor: 'user-owner',
    text: 'yes',
    addressed: true,
    send: async (msg) => sent.push(msg),
  });
  assert.equal(late.resolved, true);
  await late.process();
  assert.match(sent.at(-1), /已处理/);
});

test('HarnessApprovalQueue auto-rejects recovered or oversized approvals and rejects pending items on closeRoute', async () => {
  const responses = [];
  const sent = [];
  const queue = new HarnessApprovalQueue({
    label: 'TestIM',
    logger: { warn: () => {}, error: () => {} },
  });

  // Recovered interaction -> immediately rejected
  await queue.handleRequested(
    makeApprovalInteraction({
      approvalId: 'apr-rec',
      recovered: true,
      respond: async (res) => responses.push(res),
    }),
    { key: 'chat-2', actor: 'u1', send: async (m) => sent.push(m) },
  );
  assert.equal(responses.at(-1).value.outcome, 'rejected');

  // Oversized arguments -> safely rejected and user notified
  await queue.handleRequested(
    makeApprovalInteraction({
      approvalId: 'apr-big',
      args: { blob: 'x'.repeat(7_000) },
      respond: async (res) => responses.push(res),
    }),
    { key: 'chat-2', actor: 'u1', send: async (m) => sent.push(m) },
  );
  assert.equal(responses.at(-1).value.outcome, 'rejected');
  assert.match(sent.at(-1), /已安全拒绝/);

  // closeRoute rejects pending approvals
  await queue.handleRequested(
    makeApprovalInteraction({
      approvalId: 'apr-close',
      respond: async (res) => responses.push(res),
    }),
    { key: 'chat-2', actor: 'u1', send: async (m) => sent.push(m) },
  );
  assert.equal(queue.hasPending('chat-2'), true);
  await queue.closeRoute('chat-2');
  assert.equal(queue.hasPending('chat-2'), false);
  assert.equal(responses.at(-1).value.outcome, 'rejected');
});
