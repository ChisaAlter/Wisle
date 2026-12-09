function muxPayload(frame) {
  const envelope = frame?.envelope;
  const nested = envelope?.payload && typeof envelope.payload === 'object'
    ? envelope.payload
    : envelope;
  const rpcId = typeof frame?.rpcId === 'string' && frame.rpcId
    ? frame.rpcId
    : (typeof envelope?.rpcId === 'string' ? envelope.rpcId : '');
  return { rpcId, payload: nested && typeof nested === 'object' ? nested : null };
}

function approvalFromMux(frame) {
  const { rpcId, payload } = muxPayload(frame);
  if (!rpcId || payload?.type !== 'approval/requested') return null;
  return {
    rpcId,
    sessionId: payload.sessionId || '',
    approvalId: payload.approvalId || '',
    title: payload.toolName || '需要审批',
    command: payload.reason || '',
    actions: [
      { id: 'rejected', label: '拒绝', variant: 'ghost', outcome: 'rejected' },
      { id: 'allowed-once', label: '允许一次', variant: 'primary', outcome: 'allowed-once' },
    ],
    host: true,
  };
}

function approvalResolvedId(frame) {
  const { payload } = muxPayload(frame);
  if (payload?.type !== 'approval/resolved') return '';
  return typeof payload.approvalId === 'string' ? payload.approvalId : '';
}

function runningFromMux(frame) {
  const { payload } = muxPayload(frame);
  if (payload?.type !== 'host/session-status' && payload?.type !== 'session/running') return null;
  if (typeof payload.running !== 'boolean') return null;
  return payload.running;
}

/** @param {any} event */
function isStreamingChunkEvent(event) {
  return event?.type === 'assistant/chunk';
}

function muxEventShouldApply(payload) {
  if (!payload || payload.type !== 'session/event') return false;
  return Boolean(payload.event && typeof payload.event.type === 'string');
}

const LIVE_MUX_STALL_MS = 6000;

/**
 * Fallback polling predicate for `startLiveFollow`. Polls immediately when
 * approvals or outbox entries need confirmation, when no live mux subscription
 * is active, or when live mux frames have been absent/stalled; skips polling
 * while live mux frames are actively streaming.
 */
function shouldPollLiveHistory({
  now = Date.now(),
  lastLiveMuxAt = 0,
  running = false,
  hasPendingApprovals = false,
  hasOutbox = false,
  hasMuxSubscription = false,
  stallMs = LIVE_MUX_STALL_MS,
} = {}) {
  if (!running && !hasPendingApprovals && !hasOutbox) return false;
  if (hasPendingApprovals || hasOutbox) return true;
  if (!hasMuxSubscription) return true;
  if (!lastLiveMuxAt) return true;
  return now - lastLiveMuxAt >= stallMs;
}

export {
  approvalFromMux,
  approvalResolvedId,
  isStreamingChunkEvent,
  muxEventShouldApply,
  muxPayload,
  runningFromMux,
  shouldPollLiveHistory,
};
