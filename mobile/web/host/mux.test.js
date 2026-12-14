import test from 'node:test';
import assert from 'node:assert/strict';
import {
  approvalFromMux,
  approvalResolvedId,
  isStreamingChunkEvent,
  muxEventShouldApply,
  questionFromMux,
  questionResolvedId,
  runningFromMux,
  shouldPollLiveHistory,
} from './mux.js';
import { hostHistoryPage, mergeLatestHistory } from './history.js';
import { foldEvents } from '../conversation/fold.js';

test('approvalFromMux reads rpcId and tool name from a mux envelope', () => {
  const pending = approvalFromMux({
    rpcId: 'r1',
    envelope: {
      type: 'server-request',
      rpcId: 'r1',
      payload: {
        type: 'approval/requested',
        sessionId: 's1',
        approvalId: 'a1',
        toolName: 'bash',
        reason: 'rm -rf',
      },
    },
  });
  assert.equal(pending.rpcId, 'r1');
  assert.equal(pending.approvalId, 'a1');
  assert.equal(pending.title, 'bash');
  assert.equal(pending.actions.length, 2);
});

test('approvalFromMux shows the target, not unrelated execution details', () => {
  const result = approvalFromMux({ rpcId: 'live', envelope: { payload: {
    type: 'approval/requested', approvalId: 'a1', sessionId: 's1',
    title: '核对报告', toolName: 'check', reason: '检查本次改动',
    targetSummary: { command: 'npm test', path: '报告', unrelated: 'omit' },
    targetDeviceId: 'desk-qa', expiresAtMs: Date.now() + 60000,
  } } });
  assert.equal(result.title, '核对报告');
  assert.match(result.command, /^检查本次改动\n工具：check\n命令：npm test\n目录：报告\n设备：desk-qa\n有效至 \d\d:\d\d:\d\d$/);
});

test('approvalResolvedId returns the settled approval id', () => {
  assert.equal(approvalResolvedId({
    rpcId: 'r2',
    envelope: { type: 'approval/resolved', approvalId: 'a1' },
  }), 'a1');
});

test('runningFromMux reads host/session-status including idle', () => {
  assert.equal(runningFromMux({
    rpcId: 'r3',
    envelope: {
      type: 'server-request',
      payload: { type: 'host/session-status', sessionId: 's1', running: false },
    },
  }), false);
  assert.equal(runningFromMux({
    rpcId: 'r4',
    envelope: {
      type: 'server-request',
      payload: { type: 'host/session-status', sessionId: 's1', running: true },
    },
  }), true);
});

test('muxEventShouldApply accepts assistant/chunk and other session/event frames', () => {
  assert.equal(muxEventShouldApply({
    type: 'session/event',
    sessionId: 's1',
    event: { type: 'assistant/chunk', seq: 9 },
  }), true);
  assert.equal(muxEventShouldApply({
    type: 'session/event',
    sessionId: 's1',
    event: { type: 'tool/call', seq: 10 },
  }), true);
  assert.equal(muxEventShouldApply({
    type: 'session/event',
    sessionId: 's1',
  }), false);
  assert.equal(isStreamingChunkEvent({ type: 'assistant/chunk' }), true);
  assert.equal(isStreamingChunkEvent({ type: 'assistant/message' }), false);
});

test('shouldPollLiveHistory skips polling during active live mux and falls back when stalled or awaiting approvals/outbox', () => {
  assert.equal(shouldPollLiveHistory({
    now: 10_000,
    lastLiveMuxAt: 9_500,
    running: true,
    hasMuxSubscription: true,
  }), false);
  assert.equal(shouldPollLiveHistory({
    now: 20_000,
    lastLiveMuxAt: 9_500,
    running: true,
    hasMuxSubscription: true,
  }), true);
  assert.equal(shouldPollLiveHistory({
    now: 10_000,
    lastLiveMuxAt: 0,
    running: true,
    hasMuxSubscription: true,
  }), true);
  assert.equal(shouldPollLiveHistory({
    now: 10_000,
    lastLiveMuxAt: 9_500,
    running: true,
    hasMuxSubscription: false,
  }), true);
  assert.equal(shouldPollLiveHistory({
    now: 10_000,
    lastLiveMuxAt: 9_500,
    running: true,
    hasMuxSubscription: true,
    hasPendingApprovals: true,
  }), true);
  assert.equal(shouldPollLiveHistory({
    now: 10_000,
    lastLiveMuxAt: 9_500,
    running: true,
    hasMuxSubscription: true,
    hasOutbox: true,
  }), true);
  assert.equal(shouldPollLiveHistory({
    now: 10_000,
    lastLiveMuxAt: 0,
    running: false,
    hasMuxSubscription: true,
  }), false);
});

test('streamed assistant/chunk events reconcile cleanly with assistant/message and mergeLatestHistory', () => {
  const streamed = [
    { event: { type: 'turn/start', seq: 10, data: { turn: 1 } } },
    { event: { type: 'assistant/chunk', seq: 11, data: { turn: 1, chunk: { type: 'text-delta', index: 0, text: 'Hello ' } } } },
    { event: { type: 'assistant/chunk', seq: 12, data: { turn: 1, chunk: { type: 'text-delta', index: 0, text: 'world' } } } },
  ];
  // While turn is still open and history has not committed assistant/message yet,
  // mergeLatestHistory preserves trailing live chunks without flicker.
  const midTurnHistory = hostHistoryPage({
    hasMore: true,
    events: [{ event: { type: 'turn/start', seq: 10, data: { turn: 1 } } }],
  });
  const mergedMid = mergeLatestHistory(streamed, midTurnHistory);
  const midRows = foldEvents(mergedMid.events);
  assert.equal(midRows.length, 1);
  assert.equal(midRows[0].role, 'assistant');
  assert.equal(midRows[0].text, 'Hello world');
  assert.equal(midRows[0].running, true);

  // Once assistant/message + turn/end commit, mergeLatestHistory replaces chunks cleanly with no duplicates.
  const committedHistory = hostHistoryPage({
    hasMore: true,
    events: [
      { event: { type: 'turn/start', seq: 10, data: { turn: 1 } } },
      { event: { type: 'assistant/message', seq: 13, data: { turn: 1, message: { content: [{ type: 'text', text: 'Hello world!' }] } } } },
      { event: { type: 'turn/end', seq: 14, data: { turn: 1 } } },
    ],
  });
  const mergedFinal = mergeLatestHistory(streamed, committedHistory);
  const finalRows = foldEvents(mergedFinal.events);
  assert.equal(finalRows.length, 1);
  assert.equal(finalRows[0].role, 'assistant');
  assert.equal(finalRows[0].text, 'Hello world!');
  assert.equal(finalRows[0].running, false);
});

test('questionFromMux parses question/requested frames across sessions', () => {
  const q = questionFromMux({
    rpcId: 'q-rpc-1',
    envelope: {
      type: 'server-request',
      rpcId: 'q-rpc-1',
      payload: {
        type: 'question/requested',
        sessionId: 'bg-session',
        requestId: 'req-42',
        callId: 'call-9',
        questions: [{ id: 'q1', header: '选择部署环境', question: '部署到哪一个环境？' }],
      },
    },
  });
  assert.equal(q.rpcId, 'q-rpc-1');
  assert.equal(q.sessionId, 'bg-session');
  assert.equal(q.requestId, 'req-42');
  assert.equal(q.callId, 'call-9');
  assert.equal(q.title, '选择部署环境');
  assert.equal(q.questions.length, 1);
});

test('questionResolvedId reads requestId or id from question/resolved frames', () => {
  assert.equal(questionResolvedId({
    rpcId: 'q-rpc-2',
    envelope: {
      type: 'server-request',
      payload: { type: 'question/resolved', sessionId: 'bg-session', requestId: 'req-42' },
    },
  }), 'req-42');
  assert.equal(questionResolvedId({
    rpcId: 'q-rpc-3',
    envelope: { type: 'question/resolved', id: 'req-43' },
  }), 'req-43');
});
