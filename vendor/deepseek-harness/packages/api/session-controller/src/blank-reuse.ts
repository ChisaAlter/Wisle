/** Pure eligibility rules for reusing an otherwise blank Session. */

import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionInspection } from '@deepseek-ai/dsh-session-persistence'
import type { SessionEnsureBlankValue } from './types.ts'

// These optional domains can persist work before opening a turn. Compare their
// event names without loading a goal/schedule plugin to inspect a cold Session.
const PRETURN_WORK_EVENTS: ReadonlySet<string> = new Set(['goal/change', 'schedule/change'])

/** Capture an attached Session at one point in time without activating or writing it. */
export function inspectAttachedSession(session: Pick<Session, 'header' | 'inheritedEventCount' | 'snapshotEvents'>): SessionInspection {
  return {
    meta: session.header,
    inheritedEventCount: session.inheritedEventCount,
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    events: session.snapshotEvents(),
  }
}

/**
 * Decide whether a complete cold or attached inspection is still an ordinary
 * blank Session that navigation may reuse.
 *
 * The summary `blank` bit deliberately is not used here. A title or a
 * presentation release leaves the Session list blank while still making the
 * identity unsuitable for reuse by a different conversation owner.
 */
export function canReuseBlankInspection(inspection: SessionInspection): boolean {
  const { meta } = inspection
  if (meta.parentSession !== undefined || meta.isSeeded || Number(inspection.inheritedEventCount) > 0) return false
  if (meta.origin === 'subagent') return false

  for (const event of inspection.events as readonly SessionEvent[]) {
    if (PRETURN_WORK_EVENTS.has(event.type)) return false
    switch (event.type) {
      case 'agent/inbox/spliced':
        if (event.data.inserted.length > 0) return false
        break
      case 'turn/start':
      case 'session/title':
      case 'user/message':
      case 'assistant/message':
      case 'system/message':
      case 'tool/result':
        return false
      case 'session/presentation':
        // A null release is harmless only when no non-null presentation ever
        // appeared. Any non-null record is sticky by definition, even if the
        // latest summary has since folded it away.
        if (event.data !== null) return false
        break
      default:
        break
    }
  }
  return true
}

/** Match a cold draft and a live draft by their last selection, including changes after creation. */
export function recordedBlankPreset(inspection: SessionInspection): string | undefined {
  const selection = (inspection.events as readonly SessionEvent[]).findLast(event => event.type === 'agent-preset/selected')
  return selection?.data.agentPreset ?? inspection.meta.agentPreset
}

const COMPLETED_OPERATION_MAX_ENTRIES = 64

/**
 * Coordinates idempotent `operationId` replay and per-location serialization for
 * `BlankSessionPort.ensureBlank()` on the Host.
 */
export class BlankSessionCoordinator {
  private readonly inFlightByOp = new Map<string, Promise<SessionEnsureBlankValue>>()
  private readonly completedByOp = new Map<string, SessionEnsureBlankValue>()
  private readonly locationQueues = new Map<string, Promise<void>>()

  /**
   * Run one `ensureBlank` operation with deterministic `operationId` idempotency
   * (scoped by location and preset so distinct targets never collide) and
   * per-location mutual exclusion so concurrent callers serialize cleanly.
   */
  run(
    operationKey: string | undefined,
    locationKey: string,
    work: () => Promise<SessionEnsureBlankValue>,
  ): Promise<SessionEnsureBlankValue> {
    if (operationKey !== undefined) {
      const cached = this.completedByOp.get(operationKey)
      if (cached !== undefined) return Promise.resolve(cached)
      const inflight = this.inFlightByOp.get(operationKey)
      if (inflight !== undefined) return inflight
    }

    const execute = async (): Promise<SessionEnsureBlankValue> => {
      const result = await this.serializeLocation(locationKey, work)
      if (operationKey !== undefined) {
        this.rememberCompleted(operationKey, result)
      }
      return result
    }

    const promise = execute()
    if (operationKey !== undefined) {
      this.inFlightByOp.set(operationKey, promise)
      const clear = (): void => {
        if (this.inFlightByOp.get(operationKey) === promise) {
          this.inFlightByOp.delete(operationKey)
        }
      }
      void promise.then(clear, clear)
    }
    return promise
  }

  private async serializeLocation<T>(locationKey: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locationQueues.get(locationKey) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => current)
    this.locationQueues.set(locationKey, tail)
    await previous
    try {
      return await work()
    } finally {
      release()
      if (this.locationQueues.get(locationKey) === tail) {
        this.locationQueues.delete(locationKey)
      }
    }
  }

  private rememberCompleted(key: string, value: SessionEnsureBlankValue): void {
    this.completedByOp.delete(key)
    this.completedByOp.set(key, value)
    for (const oldest of this.completedByOp.keys()) {
      if (this.completedByOp.size <= COMPLETED_OPERATION_MAX_ENTRIES) break
      this.completedByOp.delete(oldest)
    }
  }
}

/** Build a stable deduplication key for an `ensureBlank` operationId + location + preset. */
export function blankOperationKey(
  operationId: string | undefined,
  locationKey: string,
  agentPreset: string | undefined,
  peerId?: string,
): string | undefined {
  if (operationId === undefined || operationId.length === 0) return undefined
  return JSON.stringify([peerId, operationId, locationKey, agentPreset])
}

/** Order candidate blank session ids: explicit `preferredSessionId` hint first, then unique candidates. */
export function orderBlankCandidates(
  preferred: SessionId | undefined,
  candidates: readonly SessionId[],
): SessionId[] {
  const ordered: SessionId[] = []
  const seen = new Set<SessionId>()
  if (preferred !== undefined) {
    seen.add(preferred)
    ordered.push(preferred)
  }
  for (const id of candidates) {
    if (!seen.has(id)) {
      seen.add(id)
      ordered.push(id)
    }
  }
  return ordered
}
