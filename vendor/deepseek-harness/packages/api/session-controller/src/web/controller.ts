/** Web opening aggregation over one observation and a shared transforming buffer. */

import { performance } from 'node:perf_hooks'
import type { Context } from '@deepseek-ai/cordis'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionObservation, SessionObservationTrace } from '@deepseek-ai/dsh-session-query'
import type { HistoryController } from '../history/controller.ts'
import { addressId, rejectNotFound } from '../history.ts'
import { EventListener, ListenerBuffer } from '../history/listener.ts'
import {
  history,
  isReadTraceEnabled,
  projections,
  resolveHistoryRequest,
  validateObservationAddress,
} from '../history/controller.ts'
import type {
  SessionFollowFrame,
  SessionFollowRequest,
  SessionReadFrame,
  SessionReadOpenRequest,
  SessionReadTrace,
} from '../types.ts'

const roundMs = (value: number): number => Number(value.toFixed(2))

/** Combines opening data and consumes transformed listener output from one queue. */
export class WebController {

  /**
   * @param ctx - Host context carrying Session queries and identity projections.
   * @param historyController - passive reading and listener construction.
   * @param promote - background activation requested before an opening snapshot is delivered.
   * @param watch - marks the followed Session as watched until its stream ends.
   */
  constructor(
    private readonly ctx: Context,
    private readonly historyController: HistoryController,
    private readonly promote: (observation: SessionObservation) => void,
    private readonly watch: (sessionId: SessionId) => () => void = () => () => {},
    private readonly onReadActivity: (active: boolean) => void = () => {},
  ) {}

  /**
   * Open a history snapshot and follow uncovered history and assistant notifications.
   * @param request - Session identity, page budget, assistant output and optional activation (default false).
   * @param signal - cancellation for opening and streaming.
   * @returns an opening snapshot followed by uncovered queued increments.
   */
  async *follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    const requestReceivedAt = Date.now()
    const tTotal0 = performance.now()
    const traceEnabled = isReadTraceEnabled(request.trace)
    const obsTrace: SessionObservationTrace | undefined = traceEnabled
      ? { persistenceStatMs: 0, logReadMs: 0, decodeMs: 0, prepareMs: 0, projectionsMs: 0 }
      : undefined
    const sessionId = addressId(request.address)
    using _watched = { [Symbol.dispose]: this.watch(sessionId) }
    const spec = resolveHistoryRequest(request)
    using queue = new ListenerBuffer<SessionFollowFrame>(this.ctx, signal)
    using listener = new EventListener(this.ctx, sessionId, signal, queue)
    const streams = this.historyController.streamsListener
    using assistantListener = request.assistantStream === true
      ? streams.bind(sessionId, signal, queue)
      : undefined
    using observation = await this.historyController.usingObservation(
      { sessionId, projection: true, ...(obsTrace === undefined ? {} : { traceOut: obsTrace }) },
      signal,
    ).catch((error: unknown) => {
      if (remoteErrorOf(error)?.code === 'session/not-found') rejectNotFound(request.address)
      throw error
    })
    validateObservationAddress(request.address, observation)
    const tPage0 = performance.now()
    const pageData = history(observation, spec)
    const projData = projections(observation)
    const pageBuildMs = performance.now() - tPage0
    const trace: SessionReadTrace | undefined = traceEnabled && obsTrace !== undefined
      ? {
        ...(request.navigationId === undefined ? {} : { navigationId: request.navigationId }),
        sessionId,
        source: observation.source,
        hostRequestReceivedAt: requestReceivedAt,
        hostPersistenceStatMs: roundMs(obsTrace.persistenceStatMs),
        hostLogReadMs: roundMs(obsTrace.logReadMs),
        hostDecodeMs: roundMs(obsTrace.decodeMs),
        hostPrepareMs: roundMs(obsTrace.prepareMs),
        hostProjectionsMs: roundMs(obsTrace.projectionsMs),
        hostPageBuildMs: roundMs(pageBuildMs),
        hostSnapshotSentAt: Date.now(),
        hostTotalMs: roundMs(performance.now() - tTotal0),
        framesRead: 0,
        totalFrames: 0,
        bytesRead: 0,
        usedTailCache: false,
        payloadBytes: Buffer.byteLength(JSON.stringify(pageData.records), 'utf8'),
        blockCount: pageData.records.length,
        recordCount: pageData.records.length,
      }
      : undefined
    let opening: SessionFollowFrame = {
      type: 'snapshot',
      header: { ...observation.header },
      projections: projData,
      ...pageData,
      ...(trace === undefined ? {} : { trace }),
    }
    listener.setCursor(opening.cursor)
    if (assistantListener !== undefined) {
      const { baseline: assistantStream, ordinal } = assistantListener.snapshot()
      opening = { ...opening, assistantStream }
      assistantListener.setOrdinalCut(ordinal)
    }
    // Increments come from the queue, so the opening ends this lease in every branch;
    // activation continues on its own retained lease. When activate === true, schedule
    // promotion after yielding the opening snapshot so first-frame delivery is never
    // delayed by Agent resume; when activate !== true, stay strictly read-only.
    let promotion: SessionObservation | undefined
    if (request.activate === true && !signal.aborted
      && observation.header.origin !== 'subagent' && observation.source === 'prepared') {
      promotion = observation.retain()
    }
    observation[Symbol.dispose]()
    if (promotion !== undefined) {
      const retained = promotion
      setImmediate(() => {
        if (signal.aborted) {
          retained[Symbol.dispose]()
          return
        }
        try {
          this.promote(retained)
        } catch {
          retained[Symbol.dispose]()
        }
      })
    }
    yield opening
    yield* queue.items()
  }

  /**
   * Open a strictly read-only bounded session stream (`session/readOpen`).
   * - Attaches live event and optional assistant listeners BEFORE reading the baseline
   *   so zero events are dropped or duplicated between baseline and increments.
   * - Serves bounded first-screen blocks/records from the Host Versioned Read Model.
   * - Never activates `AgentRuntime`.
   */
  async *readOpen(request: SessionReadOpenRequest, signal: AbortSignal): AsyncIterable<SessionReadFrame> {
    const sessionId = addressId(request.address)
    using _watched = { [Symbol.dispose]: this.watch(sessionId) }
    using queue = new ListenerBuffer<SessionReadFrame>(this.ctx, signal)
    using listener = new EventListener(this.ctx, sessionId, signal, queue)
    const streams = this.historyController.streamsListener
    using assistantListener = request.assistantStream === true
      ? streams.bind(sessionId, signal, queue)
      : undefined

    let deferredAfterDeliver: (() => Promise<void>) | undefined
    this.onReadActivity(true)
    let baseline
    try {
      baseline = await this.historyController.readBaseline(request, signal, (task) => {
        deferredAfterDeliver = task
      })
    } finally {
      this.onReadActivity(false)
    }
    const scheduleAfterDeliver = (): void => {
      if (deferredAfterDeliver === undefined) return
      const task = deferredAfterDeliver
      deferredAfterDeliver = undefined
      setImmediate(() => { void task().catch(() => {}) })
    }
    // When caller already holds an exact baseline cursor (e.g. from ensureBlank) and
    // no newer events landed beyond fromCursor, attach incrementally without re-sending old records.
    if (request.fromCursor !== undefined && baseline.cursor <= request.fromCursor) {
      listener.setCursor(request.fromCursor)
      if (assistantListener !== undefined) {
        const { baseline: assistantStream, ordinal } = assistantListener.snapshot()
        baseline = { ...baseline, assistantStream }
        assistantListener.setOrdinalCut(ordinal)
      }
      // Schedule via setImmediate right before yielding: `yield` resolves in the
      // microtask queue BEFORE check-phase setImmediate runs, guaranteeing baseline
      // delivery precedes sidecar writes even if the caller pauses before next().
      scheduleAfterDeliver()
      yield {
        ...baseline,
        page: {
          blocks: [],
          records: [],
          hasMore: baseline.page.hasMore,
          totalBytes: 0,
          truncated: false,
        },
      }
      yield* queue.items()
      return
    }

    listener.setCursor(baseline.cursor)
    if (assistantListener !== undefined) {
      const { baseline: assistantStream, ordinal } = assistantListener.snapshot()
      baseline = { ...baseline, assistantStream }
      assistantListener.setOrdinalCut(ordinal)
    }
    scheduleAfterDeliver()
    yield baseline
    yield* queue.items()
  }
}
