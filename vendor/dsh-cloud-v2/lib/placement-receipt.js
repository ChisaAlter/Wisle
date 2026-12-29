import { check, hash } from './placement-files.js';

/** @typedef {import('./placement-types.js').Host} Host */
/** @typedef {Awaited<ReturnType<typeof readLog>>} SessionLog */

/** @param {Host["sessionPersistence"]} persistence @param {string} id */
export async function readLog(persistence, id) {
  await persistence.flush();
  const handle = await persistence.open(id, 'read');
  try {
    const { events } = await handle.read();
    return { events, header: handle.header, inheritedEventCount: handle.inheritedEventCount };
  } finally {
    await handle.close();
  }
}

// A placement receipt covers the imported prefix, not the mutable tail.
// Include immutable header fields so moving the journal into another
// directory or changing its lineage also invalidates this proof.
/** @param {SessionLog} log @param {number} throughSeq */
export function prefixDigest({ events, header, inheritedEventCount }, throughSeq) {
  check(Number.isSafeInteger(throughSeq) && throughSeq >= 0 &&
    events[throughSeq]?.seq === throughSeq, 'SESSION_LOG_CONFLICT');
  return hash(JSON.stringify([
    header.version, header.id, header.createdAt, header.cwd, header.origin, header.parentSession,
    header.isSeeded, header.delegationDepth, header.agentPreset, inheritedEventCount,
    events.slice(0, throughSeq + 1),
  ]));
}

/**
 * @param {Host} ctx
 * @param {string} kind
 * @param {string} sessionId
 * @param {{ targetThroughSeq: number; prefixDigest?: string }} receipt
 */
export async function confirmActiveSession(ctx, kind, sessionId, receipt) {
  // Following a cold session starts Host initialization in the background.
  // Join that activation before allowing an immediate reverse transfer.
  if (kind === 'session' && receipt.prefixDigest) {
    const controller = ctx.get('sessionController');
    check(controller, 'SESSION_CONTROLLER_UNAVAILABLE');
    const resolved = await controller.resolveAgent(sessionId);
    check('agent' in resolved && resolved.agent.id === sessionId, 'SESSION_NOT_READY');
  }
  const log = await readLog(ctx.sessionPersistence, sessionId);
  const digest = prefixDigest(log, receipt.targetThroughSeq);
  check(log.header.id === sessionId && (receipt.prefixDigest
    ? digest === receipt.prefixDigest
    : log.events.length === receipt.targetThroughSeq + 1), 'SESSION_LOG_CONFLICT');
}
