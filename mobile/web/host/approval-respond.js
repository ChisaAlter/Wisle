function isHostRpcTimeout(error) {
  return /Timeout waiting for message/i.test(String(error?.message || error || ''));
}

function historyEventsOf(payload) {
  if (Array.isArray(payload?.events)) return payload.events;
  if (Array.isArray(payload)) return payload;
  return [];
}

/** @param {any[]} events @param {string} id */
function decisionIn(events, id) {
  for (const row of events) {
    const event = row?.event || row;
    if (id && event?.type === 'approval/decided' && event.data?.id === id) return event.data;
  }
  return null;
}

const differentDecision = () => ({ ok: false, error: new Error('此请求已有其他决定，请查看最新结果。') });

async function deliverApprovalRespond({ hostCall, client, pending, outcome, loadHistory }) {
  const body = {
    rpcId: pending.rpcId,
    value: {
      sessionId: pending.sessionId,
      approvalId: pending.approvalId,
      outcome,
    },
  };
  try {
    const result = await hostCall(client, 'respond', body);
    if (result?.status === 'already-resolved' && result.outcome !== outcome) return differentDecision();
    return { ok: true };
  } catch (error) {
    if (!isHostRpcTimeout(error) || typeof loadHistory !== 'function') {
      return { ok: false, error };
    }
    try {
      const payload = await loadHistory(pending.sessionId);
      // A cloud approval might never be in the last page of session history.
      const decision = decisionIn(historyEventsOf(payload), pending.approvalId);
      if (decision) {
        if (decision.outcome && decision.outcome !== outcome) return differentDecision();
        return { ok: true, ackMissing: true };
      }
    } catch {
      // Keep the original timeout when history cannot be probed.
    }
    return { ok: false, error };
  }
}

export { deliverApprovalRespond, isHostRpcTimeout };
