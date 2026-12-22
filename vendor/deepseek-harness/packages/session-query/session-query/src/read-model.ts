/**
 * Bounded read-model orchestration over live Sessions, indexed JSONL persistence,
 * and Fail-Closed full-observation fallback.
 *
 * @module @deepseek-ai/dsh-session-query/read-model
 */

import { performance } from 'node:perf_hooks'
import type { Context } from '@deepseek-ai/cordis'
import {
  SessionLogOffset,
  SessionSeq,
  isAppendSurfaceEvent,
} from '@deepseek-ai/dsh-session'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset as SessionLogOffsetType,
  SessionSeqCursor,
} from '@deepseek-ai/dsh-session'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type { SessionPresentation } from './types.ts'
import { SessionQueryError } from './config.ts'
import type { SessionObservationReader } from './observation.ts'

const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/** Per-stage timing breakdown for one Host Session read operation. */
export interface SessionBoundedReadTrace {
  readonly source: 'live' | 'read-model' | 'read-model-catchup' | 'prepared' | 'full-fallback'
  readonly fallbackReason?: string
  readonly persistenceStatMs: number
  readonly logReadMs: number
  readonly decodeMs: number
  readonly prepareMs: number
  readonly projectionsMs: number
  readonly framesRead: number
  readonly totalFrames: number
  readonly bytesRead: number
  readonly usedTailCache: boolean
}

/** Optional minimal context seed carried by a Versioned Read Model checkpoint. */
export interface SessionReadContextSeed {
  readonly title?: string
  readonly presentation?: SessionPresentation | null
  readonly agentPreset?: string
  readonly blank: boolean
  readonly lastPromptAt?: number
  readonly openTurn?: { readonly turn: number; readonly startSeq: number; readonly openStep?: number }
  readonly pendingToolCallIds: readonly string[]
  readonly hasPendingInteraction: boolean
  readonly continuationEnding: number | null
}

/** Optional projection checkpoint persisted in a Versioned Read Model sidecar. */
export interface IndexedProjectionCheckpoint {
  readonly projectionRevision: string
  readonly asOfSeq: number
  readonly values: ProjectionSnapshot['values']
  readonly meta: ProjectionSnapshot['meta']
}

/** Large payload directory entry returned by an indexed persistence backend. */
export interface IndexedLargePayloadRange {
  readonly seq: number
  readonly approxBytes: number
  readonly frameIndex: number
}

/** Request passed to {@link SessionQueryEngine.observeBoundedPage}. */
export interface SessionBoundedPageRequest {
  readonly beforeSeq?: number
  readonly throughSeq?: number
  readonly maxMessages: number
  readonly turnWindow?: {
    readonly minMessages: number
    readonly minTurns: number
  }
  readonly anchor?:
    | { readonly kind: 'tail' }
    | { readonly kind: 'turn'; readonly turn: number }
    | { readonly kind: 'event'; readonly seq: number }
  readonly expandSeq?: number
  readonly projectionMode?: 'all' | 'none'
  readonly signal?: AbortSignal
}

/** Bounded read result returned by {@link SessionQueryEngine.observeBoundedPage}. */
export interface SessionBoundedPageResult {
  readonly source: 'live' | 'read-model' | 'read-model-catchup' | 'prepared' | 'full-fallback'
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffsetType
  readonly persistedEventCount?: SessionLogOffsetType
  readonly durableCommittedSeq: number
  readonly cursor: SessionSeqCursor
  readonly revision?: string
  readonly events: readonly SessionEvent[]
  readonly hasMore: boolean
  readonly projections?: ProjectionSnapshot
  readonly contextSeed?: SessionReadContextSeed
  readonly largePayloadRanges?: readonly IndexedLargePayloadRange[]
  /** Deferred sidecar/checkpoint write callback to invoke via `setImmediate` AFTER yielding baseline. */
  readonly afterDeliver?: () => Promise<void>
  readonly trace: SessionBoundedReadTrace
}

/** Structural duck-type for a persistence backend supporting Versioned Read Model range reads. */
interface IndexedPersistenceBackend {
  readIndexedPage(
    id: SessionId,
    options: {
      readonly beforeSeq?: number
      readonly throughSeq?: number
      readonly maxMessages: number
      readonly turnWindow?: { readonly minMessages: number; readonly minTurns: number }
      readonly anchor?: SessionBoundedPageRequest['anchor']
      readonly expandSeq?: number
      readonly deferSidecarWrite?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<{
    readonly header: SessionHeader
    readonly inheritedEventCount: SessionLogOffsetType
    readonly persistedEventCount: SessionLogOffsetType
    readonly durableCommittedSeq: number
    readonly cursor: number
    readonly revision: string
    readonly events: readonly SessionEvent[]
    readonly hasMore: boolean
    readonly contextSeed: SessionReadContextSeed
    readonly projectionCheckpoint?: IndexedProjectionCheckpoint
    readonly largePayloadRanges: readonly IndexedLargePayloadRange[]
    readonly persistSidecar?: () => Promise<void>
    readonly trace: {
      readonly source: 'read-model' | 'read-model-catchup' | 'full-fallback'
      readonly fallbackReason?: string
      readonly persistenceStatMs: number
      readonly logReadMs: number
      readonly decodeMs: number
      readonly framesRead: number
      readonly totalFrames: number
      readonly bytesRead: number
      readonly usedTailCache: boolean
    }
  }>
  ensureReadModel?(
    id: SessionId,
    signal?: AbortSignal,
    projectionCheckpoint?: IndexedProjectionCheckpoint,
  ): Promise<{ readonly durableCommittedSeq: number; readonly sourceRevision: string }>
  updateReadModelProjections?(
    id: SessionId,
    expectedRevision: string,
    checkpoint: IndexedProjectionCheckpoint,
  ): Promise<boolean>
}

function asIndexedPersistence(value: unknown): IndexedPersistenceBackend | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return typeof (value as Partial<IndexedPersistenceBackend>).readIndexedPage === 'function'
    ? value as IndexedPersistenceBackend
    : undefined
}

/**
 * Compute a deterministic, cross-restart Fail-Closed projection revision token
 * derived from the registered projection key set. Any schema/key change invalidates
 * persisted checkpoints automatically.
 */
function currentProjectionRevision(ctx: Context): string {
  const registry = ctx.get('sessionProjections')
  if (registry === undefined) return 'none'
  const keys = typeof registry.summaryKeys === 'function'
    ? [...registry.summaryKeys()].sort().join(',')
    : 'default'
  return `proj:v2:${keys}`
}

/** Exact pagination helper matching `api/session-controller`'s `paginate()` semantics. */
function paginateEvents(
  events: readonly SessionEvent[],
  beforeSeq: number | undefined,
  maxMessages: number,
  throughSeq: SessionSeqCursor,
  turnWindow?: SessionBoundedPageRequest['turnWindow'],
  anchor?: SessionBoundedPageRequest['anchor'],
): { readonly events: SessionEvent[]; readonly hasMore: boolean } {
  let effectiveBefore = beforeSeq
  if (effectiveBefore === undefined && anchor !== undefined && anchor.kind !== 'tail') {
    if (anchor.kind === 'turn') {
      let seen = 0
      for (let i = 0; i <= throughSeq; i += 1) {
        if (events[i]?.type === 'turn/start') {
          seen += 1
          if (seen === anchor.turn + 1) {
            effectiveBefore = i
            break
          }
        }
      }
    } else if (anchor.kind === 'event') {
      effectiveBefore = Math.min(throughSeq + 1, anchor.seq + 1)
    }
  }
  const end = Math.max(0, Math.min(throughSeq + 1, effectiveBefore ?? throughSeq + 1))
  let count = 0
  let turns = 0
  let cut = 0
  for (let index = end - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (turnWindow !== undefined && event.type === 'turn/start') {
      turns += 1
      if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
        cut = index
        break
      }
    }
    if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue
    count += 1
    const sources = event.sourceEventSeqs
    let groupStart = event.seq
    if (sources !== undefined) {
      for (const source of sources) {
        if (source < groupStart) groupStart = source
      }
    }
    if (count >= maxMessages) {
      cut = groupStart
      break
    }
  }
  return { events: events.slice(cut, end), hasMore: cut > 0 }
}

/**
 * Observe a bounded reading page for one live or cold Session.
 * - Live Sessions serve directly from in-memory state + incremental projections.
 * - Cold Sessions use the persistence backend's Versioned Read Model (O(page) pread / tailCache)
 *   without triggering full-log decoding or Agent activation.
 * - Non-indexed backends or Fail-Closed error cases transparently fall back to full observation.
 */
export async function observeBoundedSessionPage(
  ctx: Context,
  observations: SessionObservationReader,
  sessionId: SessionId,
  request: SessionBoundedPageRequest,
): Promise<SessionBoundedPageResult> {
  const { signal, projectionMode = 'all' } = request
  if (signal?.aborted === true) {
    throw new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED', { cause: signal.reason })
  }

  // 1. Live Session fast path
  const live = ctx.sessions.get(sessionId)
  if (live !== undefined) {
    const seq = live.seq
    const maxCursor: SessionSeqCursor = seq === 0 ? -1 : SessionSeq(seq - 1)
    const cursor: SessionSeqCursor = request.throughSeq === undefined
      ? maxCursor
      : request.throughSeq === -1 ? -1 : SessionSeq(request.throughSeq)
    if (cursor > maxCursor) {
      throw new SessionQueryError(
        `session history cut ${String(cursor)} exceeds ${String(maxCursor)}`,
        'SESSION_QUERY_INVALID_WINDOW',
      )
    }
    const tProj0 = performance.now()
    const projections = projectionMode === 'none'
      ? undefined
      : ctx.get('sessionProjections')?.getProjections(live)
    if (projections !== undefined && 'error' in projections) {
      throw new SessionQueryError(
        'failed to project session ' + sessionId, 'SESSION_QUERY_CORRUPT_SESSION', { cause: projections.error },
      )
    }
    const projectionsMs = performance.now() - tProj0

    const tRead0 = performance.now()
    let events: readonly SessionEvent[]
    let hasMore: boolean
    if (request.expandSeq !== undefined) {
      const target = request.expandSeq
      if (target >= 0 && target < seq) {
        // oxlint-disable-next-line typescript/no-deprecated -- Targeted single-event slice on live session.
        events = live.snapshotEvents(SessionLogOffset(target), SessionLogOffset(target + 1))
      } else {
        events = []
      }
      hasMore = target > 0
    } else {
      // oxlint-disable-next-line typescript/no-deprecated -- Live in-memory slice bounded to requested cut.
      const prefix = live.snapshotEvents(SessionLogOffset(0), SessionLogOffset(cursor + 1))
      const paged = paginateEvents(
        prefix,
        request.beforeSeq,
        request.maxMessages,
        cursor,
        request.turnWindow,
        request.anchor,
      )
      events = paged.events
      hasMore = paged.hasMore
    }
    const logReadMs = performance.now() - tRead0
    return {
      source: 'live',
      header: live.header,
      inheritedEventCount: live.inheritedEventCount,
      durableCommittedSeq: maxCursor,
      cursor,
      events,
      hasMore,
      ...(projections === undefined ? {} : { projections }),
      trace: {
        source: 'live',
        persistenceStatMs: 0,
        logReadMs,
        decodeMs: 0,
        prepareMs: 0,
        projectionsMs,
        framesRead: 0,
        totalFrames: 0,
        bytesRead: 0,
        usedTailCache: false,
      },
    }
  }

  // 2. Cold Session: check indexed Versioned Read Model backend
  const persistence = ctx.get('sessionPersistence')
  const indexedBackend = asIndexedPersistence(persistence)
  if (indexedBackend !== undefined) {
    let indexed
    try {
      indexed = await indexedBackend.readIndexedPage(sessionId, {
        ...(request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq }),
        ...(request.throughSeq === undefined ? {} : { throughSeq: request.throughSeq }),
        maxMessages: request.maxMessages,
        ...(request.turnWindow === undefined ? {} : { turnWindow: request.turnWindow }),
        ...(request.anchor === undefined ? {} : { anchor: request.anchor }),
        ...(request.expandSeq === undefined ? {} : { expandSeq: request.expandSeq }),
        deferSidecarWrite: true,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error: unknown) {
      if (Boolean(signal?.aborted)) {
        throw new SessionQueryError('session observation was aborted', 'SESSION_QUERY_ABORTED', { cause: signal?.reason })
      }
      if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') {
        throw new SessionQueryError(`session "${sessionId}" not found`, 'SESSION_QUERY_SESSION_NOT_FOUND', { cause: error })
      }
      if (error instanceof Error && error.name === 'SessionPersistenceCorruptionError') {
        throw new SessionQueryError(`stored session "${sessionId}" is corrupt: ${error.message}`, 'SESSION_QUERY_CORRUPT_SESSION', { cause: error })
      }
      if (error instanceof Error && error.message.includes('exceeds log cursor')) {
        throw new SessionQueryError(error.message, 'SESSION_QUERY_INVALID_WINDOW', { cause: error })
      }
      throw new SessionQueryError(
        `failed to observe session "${sessionId}": ${error instanceof Error ? error.message : String(error)}`,
        'SESSION_QUERY_PERSISTENCE_FAILED',
        { cause: error },
      )
    }

    // Re-check if a live session raced during the cold read
    const racedLive = ctx.sessions.get(sessionId)
    if (racedLive !== undefined) {
      return observeBoundedSessionPage(ctx, observations, sessionId, request)
    }

    let projections: ProjectionSnapshot | undefined
    let extraStatMs = 0
    let extraLogReadMs = 0
    let extraDecodeMs = 0
    let prepareMs = 0
    let projectionsMs = 0
    const deferredTasks: Array<() => Promise<void>> = []
    if (indexed.persistSidecar !== undefined) deferredTasks.push(indexed.persistSidecar)
    const cursor: SessionSeqCursor = indexed.cursor === -1 ? -1 : SessionSeq(indexed.cursor)

    if (projectionMode === 'all') {
      const tProj0 = performance.now()
      const registry = ctx.get('sessionProjections')
      if (registry !== undefined) {
        const expectedRev = currentProjectionRevision(ctx)
        const storedProj = indexed.projectionCheckpoint
        const canTrustDurableProj = indexed.cursor === indexed.durableCommittedSeq
        if (canTrustDurableProj
          && storedProj !== undefined
          && storedProj.projectionRevision === expectedRev
          && storedProj.asOfSeq === indexed.durableCommittedSeq) {
          projections = {
            asOfSeq: cursor,
            values: storedProj.values,
            meta: storedProj.meta,
          }
          projectionsMs = performance.now() - tProj0
        } else {
          // Hydrate exact projections once via observation reader (guaranteed 0-diff vs full Observation),
          // accurately attributing every stage to trace and deferring checkpoint disk write until after yield.
          const obsTrace = { persistenceStatMs: 0, logReadMs: 0, decodeMs: 0, prepareMs: 0, projectionsMs: 0 }
          using obs = await observations.read(sessionId, {
            ...(signal === undefined ? {} : { signal }),
            projectionMode: 'all',
            traceOut: obsTrace,
          })
          extraStatMs = obsTrace.persistenceStatMs
          extraLogReadMs = obsTrace.logReadMs
          extraDecodeMs = obsTrace.decodeMs
          prepareMs = obsTrace.prepareMs
          projectionsMs = obsTrace.projectionsMs
          projections = obs.projections
          if (canTrustDurableProj
            && projections !== undefined
            && obs.cursor === indexed.durableCommittedSeq
            && indexedBackend.updateReadModelProjections !== undefined) {
            const { values, meta } = projections
            const durableSeq = indexed.durableCommittedSeq
            const expectedRevision = indexed.revision
            deferredTasks.push(async () => {
              await indexedBackend.updateReadModelProjections!(sessionId, expectedRevision, {
                projectionRevision: expectedRev,
                asOfSeq: durableSeq,
                values,
                meta,
              }).catch(() => {})
            })
          }
        }
      }
    }

    const afterDeliver = deferredTasks.length === 0
      ? undefined
      : async () => {
        for (const task of deferredTasks) {
          await task().catch(() => {})
        }
      }

    return {
      source: indexed.trace.source,
      header: indexed.header,
      inheritedEventCount: indexed.inheritedEventCount,
      persistedEventCount: indexed.persistedEventCount,
      durableCommittedSeq: indexed.durableCommittedSeq,
      cursor,
      revision: indexed.revision,
      events: indexed.events,
      hasMore: indexed.hasMore,
      ...(projections === undefined ? {} : { projections }),
      contextSeed: indexed.contextSeed,
      largePayloadRanges: indexed.largePayloadRanges,
      ...(afterDeliver === undefined ? {} : { afterDeliver }),
      trace: {
        ...indexed.trace,
        persistenceStatMs: indexed.trace.persistenceStatMs + extraStatMs,
        logReadMs: indexed.trace.logReadMs + extraLogReadMs,
        decodeMs: indexed.trace.decodeMs + extraDecodeMs,
        prepareMs,
        projectionsMs,
      },
    }
  }

  // 3. Fallback for non-indexed persistence backends (e.g., in-memory test backends)
  const obsTrace = { persistenceStatMs: 0, logReadMs: 0, decodeMs: 0, prepareMs: 0, projectionsMs: 0 }
  using observation = await observations.read(sessionId, {
    ...(signal === undefined ? {} : { signal }),
    projectionMode,
    traceOut: obsTrace,
  })
  const cursor: SessionSeqCursor = request.throughSeq === undefined
    ? observation.cursor
    : request.throughSeq === -1 ? -1 : SessionSeq(request.throughSeq)
  if (cursor > observation.cursor) {
    throw new SessionQueryError(
      `session history cut ${String(cursor)} exceeds ${String(observation.cursor)}`,
      'SESSION_QUERY_INVALID_WINDOW',
    )
  }
  const paged = request.expandSeq !== undefined
    ? {
      events: observation.events[request.expandSeq] === undefined ? [] : [observation.events[request.expandSeq]!],
      hasMore: request.expandSeq > 0,
    }
    : paginateEvents(
      observation.events,
      request.beforeSeq,
      request.maxMessages,
      cursor,
      request.turnWindow,
      request.anchor,
    )
  const durableCommittedSeq = observation.persistedEventCount === undefined
    ? observation.cursor
    : Number(observation.persistedEventCount) - 1

  return {
    source: observation.source,
    header: observation.header,
    inheritedEventCount: observation.inheritedEventCount,
    ...(observation.persistedEventCount === undefined ? {} : { persistedEventCount: observation.persistedEventCount }),
    durableCommittedSeq,
    cursor,
    ...(observation.revision === undefined ? {} : { revision: observation.revision }),
    events: paged.events,
    hasMore: paged.hasMore,
    ...(observation.projections === undefined ? {} : { projections: observation.projections }),
    trace: {
      source: observation.source,
      persistenceStatMs: obsTrace.persistenceStatMs,
      logReadMs: obsTrace.logReadMs,
      decodeMs: obsTrace.decodeMs,
      prepareMs: obsTrace.prepareMs,
      projectionsMs: obsTrace.projectionsMs,
      framesRead: 0,
      totalFrames: 0,
      bytesRead: 0,
      usedTailCache: false,
    },
  }
}

/**
 * Passively warm one cold Session's Versioned Read Model and deterministic projection checkpoint
 * in the background without activating an Agent or mutating the V4 log.
 * No-op when the persistence backend does not support indexed read models or the session is already warm.
 */
export async function warmSessionReadModel(
  ctx: Context,
  observations: SessionObservationReader,
  sessionId: SessionId,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted === true) return false
  if (ctx.sessions.get(sessionId) !== undefined) return false
  const indexedBackend = asIndexedPersistence(ctx.get('sessionPersistence'))
  if (indexedBackend === undefined
    || indexedBackend.ensureReadModel === undefined
    || indexedBackend.updateReadModelProjections === undefined) {
    return false
  }
  const expectedRev = currentProjectionRevision(ctx)
  // Fast probe: if already indexed with a matching projectionCheckpoint, skip all heavy work.
  try {
    const probed = await indexedBackend.readIndexedPage(sessionId, {
      maxMessages: 1,
      deferSidecarWrite: true,
      ...(signal === undefined ? {} : { signal }),
    })
    if (Boolean(signal?.aborted)) return false
    if (probed.trace.source === 'read-model'
      && probed.cursor === probed.durableCommittedSeq
      && probed.projectionCheckpoint?.projectionRevision === expectedRev
      && probed.projectionCheckpoint.asOfSeq === probed.durableCommittedSeq) {
      return false
    }
    if (probed.persistSidecar !== undefined) {
      await probed.persistSidecar()
    }
    if (probed.cursor !== probed.durableCommittedSeq) return true
    const registry = ctx.get('sessionProjections')
    if (registry === undefined) return true
    using obs = await observations.read(sessionId, {
      ...(signal === undefined ? {} : { signal }),
      projectionMode: 'all',
    })
    if (Boolean(signal?.aborted)) return false
    if (obs.projections !== undefined && obs.cursor === probed.durableCommittedSeq) {
      await indexedBackend.updateReadModelProjections(sessionId, probed.revision, {
        projectionRevision: expectedRev,
        asOfSeq: probed.durableCommittedSeq,
        values: obs.projections.values,
        meta: obs.projections.meta,
      })
    }
    return true
  } catch {
    return false
  }
}
