import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalFromMux, approvalResolvedId, muxEventShouldApply, questionFromMux, questionResolvedId, runningFromMux } from './mux.js';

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

test('muxEventShouldApply skips assistant/chunk live events', () => {
  assert.equal(muxEventShouldApply({
    type: 'session/event',
    sessionId: 's1',
    event: { type: 'assistant/chunk', seq: 9 },
  }), false);
  assert.equal(muxEventShouldApply({
    type: 'session/event',
    sessionId: 's1',
    event: { type: 'tool/call', seq: 10 },
  }), true);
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
