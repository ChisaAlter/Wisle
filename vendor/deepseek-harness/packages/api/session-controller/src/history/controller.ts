/** Independent Session snapshots and passive event subscriptions. */

import { performance } from 'node:perf_hooks'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionObservation, SessionObservationTrace } from '@deepseek-ai/dsh-session-query'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import {
  DEFAULT_MAX_MESSAGES, paginate, pageRecords, entryFor, addressId,
  validateHistoryWindow, validateAddress, rejectNotFound,
} from '../history.ts'
import { EventListener, ProjectionListener } from './listener.ts'
import { SessionAssistantStreamsListener } from './assistant-stream.ts'
import { buildBoundedReadPage, deriveReadEssential, resolveReadBudget } from './read-blocks.ts'
import type {
  SessionEventFrame, SessionEventsPage, SessionPageRequest,
  SessionObserveEventRequest, SessionProjectionsRequest, SessionProjectionFrame,
  SessionAddress, SessionProjectionBaseline, SessionProjectionValues, SessionProjectionsValue, SessionWaitOutput, SessionHistoryRecord,
  SessionReadBaseline, SessionReadOpenRequest, SessionReadPage, SessionReadPageRequest, SessionReadTrace,
} from '../types.ts'

/** Whether Host-side navigation trace reporting is enabled for this request. */
export function isReadTraceEnabled(requestTrace?: boolean): boolean {
  return requestTrace === true || process.env.DSH_NAV_TRACE === '1'
}

const roundMs = (value: number): number => Number(value.toFixed(2))


/** Session snapshots do not share lifetime with passive subscriptions. */
export class HistoryController {
  private readonly checkpointWrites = new Set<Promise<void>>()
  private closing = false

  /** Reconnect state for this controller's assistant subscriptions. */
  readonly streamsListener: SessionAssistantStreamsListener

  /** @param ctx - Host context carrying Session reads and projections. */
  constructor(private readonly ctx: Context) {
    ctx.effect(() => async () => {
      this.closing = true
      await Promise.allSettled([...this.checkpointWrites])
    }, 'session-controller.history-checkpoints')
    this.streamsListener = new SessionAssistantStreamsListener(this.ctx)
  }

  /** Deliver the first page before starting optional cache writes. Drain admitted work on Host shutdown. */
  scheduleAfterDeliver(task: () => Promise<void>): void {
    if (this.closing) return
    const write = nextTurn().then(task)
    this.checkpointWrites.add(write)
    const done = (): void => { this.checkpointWrites.delete(write) }
    void write.then(done, done)
  }

  /**
   * Read a passive page of Session events at an exact cut.
   * @param request - Session identity and optional cut and page window.
   * @param signal - read cancellation.
   * @returns a page at the supplied cut, or the observed log end when omitted.
   */
  async events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    const spec = resolveHistoryRequest(request)
    try {
      return await this.usingObservation({ sessionId: addressId(request.address), projection: request.address.kind === 'subagent' }, signal, (observation) => {
        validateObservationAddress(request.address, observation)
        return history(observation, spec)
      })
    } catch (error: unknown) {
      if (remoteErrorOf(error)?.code === 'session/not-found') rejectNotFound(request.address)
      throw error
    }
  }

  /**
   * Subscribe to Session events without reading or activating the Session.
   * @param request - Session address to subscribe.
   * @param signal - stream cancellation.
   * @returns subscription readiness followed by event frames; readiness does not establish existence.
   */
  async *observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    using listener = new EventListener(this.ctx, addressId(request.address), signal)
    yield { type: 'ready' }
    yield* listener.events()
  }

  /**
   * Read exact projections or migration cache hints without activating the Session.
   * @param request - Session identity whose exact projection baseline is required.
   * @param signal - read cancellation.
   * @returns exact sequenced values, migration cache hints, or null when absent.
   */
  async projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    const { sessionId } = request
    if (sessionId.length === 0) {
      throw new RemoteError('gateway/bad-request', 'sessionId must not be empty', {})
    }
    try {
      signal.throwIfAborted()
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) {
        const snapshot = this.ctx.sessionProjections.getProjections(live)
        // A unit stopped by a failed transition fails the read as its own fold did.
        if ('error' in snapshot) throw snapshot.error
        return { kind: 'sequenced', asOfSeq: snapshot.asOfSeq, values: snapshot.values as SessionProjectionValues }
      } else {
        const stored = await this.ctx.get('sessionPersistence')?.stat(sessionId, { signal })
        signal.throwIfAborted()
        if (stored?.formatStatus === 'migration-required') {
          const cached = this.ctx.sessionProjections.getProjectionsFromCache(stored.header)
          return { kind: 'migration-required', values: { ...cached?.values } as SessionProjectionValues }
        }
        return await this.usingObservation({ sessionId: request.sessionId, projection: true }, signal, observation => ({
          kind: 'sequenced' as const,
          ...projections(observation),
        }))
      }
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || code === 'session/not-found') {
        return null
      }
      if (signal.aborted || code === 'SESSION_QUERY_ABORTED') {
        throw new RemoteError('gateway/cancelled', 'Session projection read was cancelled', {}, { cause: error })
      }
      if (remoteErrorOf(error) !== undefined) throw error
      throw new RemoteError('gateway/internal', 'Session projection read failed', {}, { cause: error })
    }
  }

  /**
   * Subscribe to projection changes without reading a baseline.
   * @param request - Session identity to subscribe without reading a baseline.
   * @param signal - stream cancellation.
   * @returns readiness followed by one change frame per driven event, listing every key it published.
   */
  async *observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    using listener = new ProjectionListener(this.ctx, request.sessionId, signal)
    yield { type: 'ready' }
    yield* listener.changes()
  }

  /**
   * Read bounded committed assistant messages through a stopping cursor.
   * @param sessionId - Session whose committed assistant messages are requested.
   * @param afterSeq - exclusive lower bound.
   * @param throughSeq - inclusive stopping-state cursor.
   * @param maxMessages - positive assistant record limit.
   * @param signal - caller cancellation, independent of a completed wait deadline.
   * @returns newest-first assistant messages and whether further matching records were omitted.
   */
  async assistantOutput(
    sessionId: SessionId, afterSeq: number, throughSeq: number, maxMessages: number, signal: AbortSignal,
  ): Promise<SessionWaitOutput> {
    return this.usingObservation({ sessionId, projection: false }, signal, (observation) => {
      if (throughSeq > observation.cursor) {
        throw new RemoteError('gateway/internal', 'Session history no longer covers the wait cursor', {})
      }
      const records: SessionHistoryRecord[] = []
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const events = observation.events
      for (let index = throughSeq; index > afterSeq; index--) {
        const event = events[index] as SessionEvent
        if (event.type !== 'assistant/message' || !isAppendSurfaceEvent(event)) continue
        if (records.length === maxMessages) return { records, truncated: true }
        records.push(entryFor(event))
      }
      return { records, truncated: false }
    })
  }

  /**
   * Read a bounded baseline for `session/readOpen` or `session/ensureBlank` via
   * the Versioned Read Model without activating any Agent.
   */
  async readBaseline(
    request: SessionReadOpenRequest,
    signal: AbortSignal,
    captureAfterDeliver?: (task: () => Promise<void>) => void,
  ): Promise<SessionReadBaseline> {
    const requestReceivedAt = Date.now()
    const tTotal0 = performance.now()
    const traceEnabled = isReadTraceEnabled(request.trace)
    const sessionId = addressId(request.address)
    const spec = resolveHistoryRequest({
      address: request.address,
      ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
      ...(request.turnWindow === undefined ? {} : { turnWindow: request.turnWindow }),
    })
    const budget = resolveReadBudget(request.budget)
    let result
    try {
      result = await this.ctx.sessionQuery.observeBoundedPage(sessionId, {
        maxMessages: spec.maxMessages,
        ...(spec.turnWindow === undefined ? {} : { turnWindow: spec.turnWindow }),
        ...(request.anchor === undefined ? {} : { anchor: request.anchor }),
        projectionMode: 'all',
        signal,
      })
    } catch (error: unknown) {
      this.mapReadError(request.address, error, signal)
    }
    signal.throwIfAborted()
    if (result.header.cwd === undefined) rejectNotFound(request.address)
    validateAddress(request.address, result.header, result.inheritedEventCount, result.projections)
    if (result.projections === undefined) {
      throw new RemoteError('session/projections-unavailable', 'Session projections are unavailable', {})
    }
    const projectionBaseline: SessionProjectionBaseline = {
      asOfSeq: result.projections.asOfSeq,
      values: result.projections.values as SessionProjectionValues,
    }
    const tPage0 = performance.now()
    const page = buildBoundedReadPage(result.events, result.hasMore, budget)
    const running = this.ctx.get('agents')?.get(sessionId)?.status === 'running'
    const essential = deriveReadEssential({
      header: result.header,
      running,
      projections: projectionBaseline,
      ...(result.contextSeed === undefined ? {} : { contextSeed: result.contextSeed }),
    })
    const pageBuildMs = performance.now() - tPage0
    const hostSnapshotSentAt = Date.now()
    const hostTotalMs = performance.now() - tTotal0

    const trace: SessionReadTrace | undefined = traceEnabled
      ? {
        ...(request.navigationId === undefined ? {} : { navigationId: request.navigationId }),
        sessionId,
        source: result.trace.source,
        ...(result.trace.fallbackReason === undefined ? {} : { fallbackReason: result.trace.fallbackReason }),
        hostRequestReceivedAt: requestReceivedAt,
        hostPersistenceStatMs: roundMs(result.trace.persistenceStatMs),
        hostLogReadMs: roundMs(result.trace.logReadMs),
        hostDecodeMs: roundMs(result.trace.decodeMs),
        hostPrepareMs: roundMs(result.trace.prepareMs),
        hostProjectionsMs: roundMs(result.trace.projectionsMs),
        hostPageBuildMs: roundMs(pageBuildMs),
        hostSnapshotSentAt,
        hostTotalMs: roundMs(hostTotalMs),
        framesRead: result.trace.framesRead,
        totalFrames: result.trace.totalFrames,
        bytesRead: result.trace.bytesRead,
        usedTailCache: result.trace.usedTailCache,
        payloadBytes: page.totalBytes,
        blockCount: page.blocks.length,
        recordCount: page.records.length,
      }
      : undefined

    if (result.afterDeliver !== undefined) {
      const deferred = result.afterDeliver
      if (captureAfterDeliver !== undefined) {
        captureAfterDeliver(deferred)
      } else {
        this.scheduleAfterDeliver(deferred)
      }
    }

    return {
      type: 'baseline',
      header: { ...result.header },
      version: {
        generation: result.header.version,
        revision: result.revision ?? `live:${String(result.cursor)}`,
      },
      cursor: result.cursor,
      durableCursor: result.durableCommittedSeq,
      essential,
      projections: projectionBaseline,
      page,
      readModelSource: result.source,
      ...(trace === undefined ? {} : { trace }),
    }
  }

  /**
   * Read one bounded older history page or expand one truncated event via `session/readPage`.
   */
  async readPage(
    request: SessionReadPageRequest,
    signal: AbortSignal,
  ): Promise<SessionReadPage> {
    const requestReceivedAt = Date.now()
    const tTotal0 = performance.now()
    const traceEnabled = isReadTraceEnabled(request.trace)
    const sessionId = addressId(request.address)
    if (request.expandSeq !== undefined
      && (!Number.isSafeInteger(request.expandSeq) || request.expandSeq < 0 || Object.is(request.expandSeq, -0))) {
      throw new RemoteError('gateway/bad-request', 'expandSeq must be a non-negative safe integer', {})
    }
    const spec = resolveHistoryRequest({
      address: request.address,
      ...(request.throughSeq === undefined ? {} : { throughSeq: request.throughSeq }),
      ...(request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq }),
      ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
      ...(request.turnWindow === undefined ? {} : { turnWindow: request.turnWindow }),
    })
    const budget = resolveReadBudget(request.budget)
    let result
    try {
      result = await this.ctx.sessionQuery.observeBoundedPage(sessionId, {
        ...(spec.beforeSeq === undefined ? {} : { beforeSeq: spec.beforeSeq }),
        ...(spec.throughSeq === undefined ? {} : { throughSeq: spec.throughSeq }),
        ...(request.expandSeq === undefined ? {} : { expandSeq: request.expandSeq }),
        maxMessages: spec.maxMessages,
        ...(spec.turnWindow === undefined ? {} : { turnWindow: spec.turnWindow }),
        projectionMode: request.address.kind === 'subagent' ? 'all' : 'none',
        signal,
      })
    } catch (error: unknown) {
      this.mapReadError(request.address, error, signal)
    }
    signal.throwIfAborted()
    if (result.header.cwd === undefined) rejectNotFound(request.address)
    validateAddress(request.address, result.header, result.inheritedEventCount, result.projections)

    const tPage0 = performance.now()
    const page = buildBoundedReadPage(result.events, result.hasMore, budget, request.expandSeq !== undefined)
    const pageBuildMs = performance.now() - tPage0
    const hostSnapshotSentAt = Date.now()
    const hostTotalMs = performance.now() - tTotal0

    const trace: SessionReadTrace | undefined = traceEnabled
      ? {
        ...(request.navigationId === undefined ? {} : { navigationId: request.navigationId }),
        sessionId,
        source: result.trace.source,
        ...(result.trace.fallbackReason === undefined ? {} : { fallbackReason: result.trace.fallbackReason }),
        hostRequestReceivedAt: requestReceivedAt,
        hostPersistenceStatMs: roundMs(result.trace.persistenceStatMs),
        hostLogReadMs: roundMs(result.trace.logReadMs),
        hostDecodeMs: roundMs(result.trace.decodeMs),
        hostPrepareMs: roundMs(result.trace.prepareMs),
        hostProjectionsMs: roundMs(result.trace.projectionsMs),
        hostPageBuildMs: roundMs(pageBuildMs),
        hostSnapshotSentAt,
        hostTotalMs: roundMs(hostTotalMs),
        framesRead: result.trace.framesRead,
        totalFrames: result.trace.totalFrames,
        bytesRead: result.trace.bytesRead,
        usedTailCache: result.trace.usedTailCache,
        payloadBytes: page.totalBytes,
        blockCount: page.blocks.length,
        recordCount: page.records.length,
      }
      : undefined

    if (result.afterDeliver !== undefined) {
      const deferred = result.afterDeliver
      this.scheduleAfterDeliver(deferred)
    }

    return {
      cursor: result.cursor,
      durableCursor: result.durableCommittedSeq,
      blocks: page.blocks,
      records: page.records,
      hasMore: page.hasMore,
      ...(page.beforeCursor === undefined ? {} : { beforeCursor: page.beforeCursor }),
      ...(page.afterCursor === undefined ? {} : { afterCursor: page.afterCursor }),
      totalBytes: page.totalBytes,
      truncated: page.truncated,
      readModelSource: result.source,
      ...(trace === undefined ? {} : { trace }),
    }
  }

  private mapReadError(address: SessionAddress, error: unknown, signal: AbortSignal): never {
    const code = (error as { readonly code?: unknown } | null | undefined)?.code
    if (code === 'SESSION_QUERY_SESSION_NOT_FOUND' || remoteErrorOf(error)?.code === 'session/not-found') {
      rejectNotFound(address)
    }
    if (code === 'SESSION_QUERY_INVALID_WINDOW') {
      throw new RemoteError('gateway/bad-request', error instanceof Error ? error.message : 'invalid history window', {})
    }
    if (signal.aborted || code === 'SESSION_QUERY_ABORTED') {
      throw new RemoteError(
        'gateway/cancelled',
        error instanceof Error ? error.message : 'Session read was cancelled',
        {},
        { cause: error },
      )
    }
    throw error
  }

  /**
   * Acquire a read without activating a Session; projections are opt-in.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - omitted to transfer lease ownership to the caller.
   * @returns a lease the caller must dispose.
   */
  usingObservation(
    request: { readonly sessionId: SessionId; readonly projection: boolean; readonly traceOut?: SessionObservationTrace }, signal: AbortSignal, callback?: undefined,
  ): Promise<SessionObservation>
  /**
   * Keep the borrowed lease alive until the callback settles, then dispose it.
   * @param request - Session identity and whether to compute projections.
   * @param signal - read cancellation.
   * @param callback - synchronous or asynchronous computation; retain a separate lease if it must escape.
   * @returns the callback result; read and callback failures propagate.
   */
  usingObservation<T>(
    request: { readonly sessionId: SessionId; readonly projection: boolean; readonly traceOut?: SessionObservationTrace }, signal: AbortSignal,
    callback: (observation: SessionObservation) => T,
  ): Promise<Awaited<T>>
  async usingObservation<T>(
    { sessionId, projection, traceOut }: { readonly sessionId: SessionId; readonly projection: boolean; readonly traceOut?: SessionObservationTrace }, signal: AbortSignal,
    callback?: (observation: SessionObservation) => T,
  ): Promise<SessionObservation | Awaited<T>> {
    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(sessionId, {
        signal,
        projectionMode: projection ? 'all' : 'none',
        ...(traceOut === undefined ? {} : { traceOut }),
      })
    } catch (error: unknown) {
      const code = (error as { readonly code?: unknown } | null | undefined)?.code
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
      }
      if (code === 'SESSION_QUERY_ABORTED') {
        // Keep the query's own message: cancellation detail was visible before this mapping.
        throw new RemoteError('gateway/cancelled',
          error instanceof Error ? error.message : 'Session read was cancelled', {}, { cause: error })
      }
      throw error
    }
    try {
      signal.throwIfAborted()
    } catch (error: unknown) {
      observation[Symbol.dispose]()
      throw error
    }
    if (callback === undefined) return observation
    using ownedObservation = observation
    return await callback(ownedObservation)
  }
}

/**
 * Validate an Address against the exact read used by a Controller.
 * @param address - caller-supplied Session address.
 * @param observation - borrowed read; subagent addresses require projections.
 */
export function validateObservationAddress(address: SessionAddress, observation: SessionObservation): void {
  if (observation.header.cwd === undefined) rejectNotFound(address)
  validateAddress(address, observation.header, observation.inheritedEventCount, observation.projections)
}

/**
 * Convert a borrowed observation to one page without acquiring or retaining it.
 * @param observation - exact read cut owned by the caller.
 * @param request - validated page window and optional inclusive cut.
 * @returns a chronological page at the requested cut.
 */
export function history(observation: SessionObservation, request: Omit<SessionPageRequest, 'address'> & { readonly maxMessages: number }): SessionEventsPage {
  const cursor = request.throughSeq === undefined ? observation.cursor
    : request.throughSeq === -1 ? -1 : SessionSeq(request.throughSeq)
  if (cursor > observation.cursor) {
    throw new RemoteError('gateway/bad-request', `session history cut ${String(cursor)} exceeds ${String(observation.cursor)}`, {})
  }
  const page = paginate(
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    observation.events,
    request.beforeSeq === undefined ? undefined : SessionLogOffset(request.beforeSeq),
    request.maxMessages,
    cursor,
    request.turnWindow,
  )
  return { cursor, records: pageRecords(page.events), hasMore: page.hasMore }
}

/**
 * Convert the projection baseline without acquiring or retaining its observation.
 * @param observation - projected read cut owned by the caller.
 * @returns the exact baseline; missing projection support fails explicitly.
 */
export function projections(observation: SessionObservation): SessionProjectionBaseline {
  const snapshot = observation.projections
  if (snapshot === undefined) throw new RemoteError('session/projections-unavailable', 'Session projections are unavailable', {})
  return { asOfSeq: snapshot.asOfSeq, values: snapshot.values as SessionProjectionValues }
}

/**
 * Validate and resolve the history page window.
 * @param request - external history window.
 * @returns the validated request with an explicit message budget.
 */
export function resolveHistoryRequest(request: SessionPageRequest): SessionPageRequest & { readonly maxMessages: number } {
  if (request.throughSeq !== undefined
    && (!Number.isSafeInteger(request.throughSeq) || request.throughSeq < -1 || Object.is(request.throughSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'throughSeq must be an integer greater than or equal to -1', {})
  }
  if (request.beforeSeq !== undefined
    && (!Number.isSafeInteger(request.beforeSeq) || request.beforeSeq < 0 || Object.is(request.beforeSeq, -0))) {
    throw new RemoteError('gateway/bad-request', 'beforeSeq must be a non-negative safe integer', {})
  }
  validateHistoryWindow(request)
  return { ...request, maxMessages: request.maxMessages ?? DEFAULT_MAX_MESSAGES }
}
