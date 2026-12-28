/** Session-specific adapters for Gateway-owned Remote stream lifecycles. */

import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import {
  RemoteJournalStream,
  RemoteSnapshotStream,
  RemoteStreamCarrierError,
  type ClientRemote,
  type RemoteStreamCarrierFailure,
  type RemoteJournalChange,
  type RemoteJournalFrame,
} from '@deepseek-ai/dsh-api-gateway/client'
import type {
  SessionAddress,
  SessionAssistantStreamBaseline,
  SessionAssistantStreamFrame,
  SessionControlFrame,
  SessionEnsureBlankRequest,
  SessionEnsureBlankValue,
  SessionHistoryRecord,
  SessionPage,
  SessionPageRequest,
  SessionProjectionBaseline,
  SessionReadBudget,
  SessionReadFrame,
  SessionReadOpenRequest,
  SessionReadPage,
  SessionReadPageRequest,
} from '../types.ts'
import type { RemoteResult, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import {
  SESSION_READ_DEFAULT_MAX_BLOCKS,
  SESSION_READ_DEFAULT_MAX_BYTES,
  SESSION_READ_DEFAULT_MAX_INLINE_TEXT_BYTES,
} from '../types.ts'
import {
  buildClientNavTraceEntry,
  isClientNavTraceEnabled,
  mintNavigationId,
  recordClientNavTrace,
} from './nav-trace.ts'
import { tailPageStart } from './sessions/buffered-pages.ts'
import {
  historyEntries,
  historyRecordFirstSeq,
  historyRecordLastSeq,
  historyRecords,
} from './sessions/history-records.ts'
import type { SessionEventLikeEntry, SessionLiveEventEntry } from './contract/events.ts'
import type { SessionRemotes } from './sessions/remotes.ts'
import { assertSessionWireEvent } from './session-wire-event.ts'

export {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS,
} from '../types.ts'

/** Pagination fields bound to an already-addressed Session journal. */
export type ClientSessionPageRequest = Omit<SessionPageRequest, 'address' | 'throughSeq'>

/** Complete generated `ctx.remote.session` namespace plus bounded read / ensureBlank ports. */
export type SessionRemote = Omit<ClientRemote['session'], 'readOpen' | 'readPage' | 'ensureBlank'> & {
  readonly readOpen?: (
    request: SessionReadOpenRequest,
    signal?: AbortSignal,
  ) => RemoteStreamHandle<SessionReadFrame, never>
  readonly readPage?: (
    request: SessionReadPageRequest,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<SessionReadPage>>
  readonly ensureBlank?: (
    request: SessionEnsureBlankRequest,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<SessionEnsureBlankValue>>
}

const DEFAULT_READ_BUDGET: SessionReadBudget = {
  maxBlocks: SESSION_READ_DEFAULT_MAX_BLOCKS,
  maxBytes: SESSION_READ_DEFAULT_MAX_BYTES,
  maxInlineTextBytes: SESSION_READ_DEFAULT_MAX_INLINE_TEXT_BYTES,
}

function addressSessionId(address: SessionAddress): string {
  return address.kind === 'session' ? address.sessionId : address.childSessionId
}

/**
 * Check whether `target` declares `name` as an own callable property.
 * Real Gateway namespace services install own method properties from generated Typert descriptors,
 * whereas `RemoteMock`'s Proxy synthesizes arbitrary properties on `get` without own descriptors.
 */
export function hasOwnRemoteMethod<T extends object, K extends keyof T>(
  target: T, name: K,
): target is T & Required<Pick<T, K>> {
  return Object.prototype.hasOwnProperty.call(target, name)
    && typeof target[name] === 'function'
}

/**
 * Resolve negotiated session read mode for an addressed session via the active
 * transport capability hook (`readOpen` when supported, `legacyFollow` for v1 fallbacks).
 */
function resolveSessionReadMode(address: SessionAddress): 'readOpen' | 'legacyFollow' | undefined {
  const transport = (globalThis as {
    readonly __DSH_TRANSPORT__?: {
      readonly getSessionReadMode?: (sessionId: string) => 'readOpen' | 'legacyFollow' | undefined
    }
  }).__DSH_TRANSPORT__
  return transport?.getSessionReadMode?.(addressSessionId(address))
}

/** Opening metadata carried only by a follow snapshot, never by loadOlder pages. */
interface SessionJournalPage extends SessionPage {
  readonly projections?: SessionProjectionBaseline
  readonly assistantStream?: SessionAssistantStreamBaseline
}

/** One complete publication from the Session journal stream. */
export type SessionJournalChange =
  | {
    readonly type: 'replace' | 'prepend'
    readonly page: SessionJournalPage
    readonly entries: readonly SessionEventLikeEntry[]
    readonly hasMore: boolean
  }
  | { readonly type: 'append'; readonly entry: SessionLiveEventEntry }
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }

function toSessionJournalChange(
  change: RemoteJournalChange<
    SessionJournalPage, SessionHistoryRecord, SessionAssistantStreamFrame
  >,
): SessionJournalChange {
  switch (change.type) {
    case 'replace':
    case 'prepend':
      return { ...change, entries: historyEntries(change.entries) }
    case 'append': {
      return {
        type: 'append',
        entry: change.entry as unknown as SessionLiveEventEntry,
      }
    }
    case 'notification':
      return { type: 'assistant-stream', frame: change.notification }
  }
}

type SessionControlBaselineFrame = Extract<SessionControlFrame, { type: 'baseline' }>
type SessionControlDeltaFrame = Exclude<SessionControlFrame, SessionControlBaselineFrame>

/** Gateway-owned control snapshot stream configured for Session frames. */
export type SessionControlStream = RemoteSnapshotStream<
  SessionControlBaselineFrame,
  SessionControlDeltaFrame
>

/** Domain sinks used by the Host-wide Session control stream. */
export interface SessionControlStreamOptions {
  /** Apply a complete baseline or one later update. */
  readonly accept: (frame: SessionControlFrame) => void
  /** Observe a retryable carrier loss before reconnection. */
  readonly carrierFailed?: (error: RemoteStreamCarrierFailure) => void
  /** Publish a terminal business or protocol failure. */
  readonly failed: (error: unknown) => void
}

/** Domain sinks used by one addressed Session event journal. */
export interface SessionEventStreamOptions {
  /** Apply one complete event-window change. */
  readonly publish: (change: SessionJournalChange) => void
  /** Observe a retryable carrier loss before reconnection. */
  readonly carrierFailed?: (error: RemoteStreamCarrierFailure) => void
  /** Publish a terminal stream, page, or protocol failure after opening. */
  readonly failed: (error: unknown) => void
  /** Optional already-applied cursor (e.g. hydrated from `ensureBlank`) for zero-snapshot attachment. */
  readonly initialCursor?: number
  /** Records for that cursor, used only if the first readOpen frame confirms the exact window. */
  readonly initialRecords?: readonly SessionHistoryRecord[]
}

/**
 * Create the Host-wide Session control snapshot stream.
 * @param remote - generated Session namespace and Gateway stream factory.
 * @param options - Session state destinations.
 * @returns an unstarted stream owned by the Client Session runtime.
 */
export function createSessionControlStream(
  remote: SessionRemotes,
  options: SessionControlStreamOptions,
): SessionControlStream {
  const stream = remote.$stream<SessionControlFrame>({
    name: 'session control stream',
    open: signal => remote.session.control(signal),
    ended: accepted => accepted
      ? new RemoteStreamCarrierError('session control stream ended without a terminal result')
      : new Error('session control stream ended before its opening snapshot'),
    ...(options.carrierFailed === undefined ? {} : { carrierFailed: options.carrierFailed }),
  })
  return new RemoteSnapshotStream<SessionControlBaselineFrame, SessionControlDeltaFrame>(stream, {
    name: 'session control stream',
    isSnapshot: (frame): frame is SessionControlBaselineFrame => frame.type === 'baseline',
    replace: options.accept,
    update: options.accept,
    failed: options.failed,
  })
}

/** Older records the published window released into memory, served to page reads before the Host. */
interface BufferedRecords {
  /** Contiguous records before the published window, oldest first. */
  records: readonly SessionHistoryRecord[]
  /** Whether the Host has history before `records`. */
  hostHasMore: boolean
}

/**
 * Gateway-owned event journal bound to one ordinary or direct-subagent Session address. Pages before the published
 * window come from buffered records first and from the Host after they run out; a replaced window drops the buffer.
 */
export class SessionEventStream extends RemoteJournalStream<
  SessionJournalPage,
  SessionHistoryRecord,
  number,
  ClientSessionPageRequest,
  SessionAssistantStreamFrame
> {
  /**
   * @param remote - generated Session namespace and Gateway stream factory.
   * @param address - durable ordinary-Session or direct-subagent address.
   * @param options - Session event-window destinations.
   */
  constructor(
    private readonly remote: SessionRemotes,
    private readonly address: SessionAddress,
    options: SessionEventStreamOptions,
  ) {
    const { publish } = options
    const buffered: BufferedRecords = { records: [], hostHasMore: false }
    super(remote, {
      name: 'session event stream',
      emptyCursor: -1,
      entries: page => page.records,
      hasMore: page => page.hasMore,
      first: historyRecordFirstSeq,
      last: historyRecordLastSeq,
      compare: (left, right) => left - right,
      follows: (left, right) => right === left + 1,
      publish: (change) => {
        if (change.type === 'replace') buffered.records = []
        publish(toSessionJournalChange(change))
      },
      ...(options.carrierFailed === undefined
        ? {}
        : { carrierFailed: options.carrierFailed }),
      failed: options.failed,
    })
    this.buffered = buffered
    this.initialCursor = options.initialCursor
    this.initialRecords = options.initialRecords
  }

  private readonly buffered: BufferedRecords
  private initialCursor: number | undefined
  private initialRecords: readonly SessionHistoryRecord[] | undefined

  /**
   * Release the start of the published window into memory; later pages before the window return it without a
   * request.
   * @param entries - durable entries at the window's start, oldest first, that the window no longer shows.
   * @param firstSeq - seq of the first entry the window still shows.
   * @param hostHasMore - whether the Host has history before `entries`; ignored while older entries are buffered.
   */
  bufferOlder(entries: readonly SessionLiveEventEntry[], firstSeq: number, hostHasMore: boolean): void {
    if (this.buffered.records.length === 0) this.buffered.hostHasMore = hostHasMore
    this.buffered.records = [...this.buffered.records, ...historyRecords(entries)]
    this.releaseBefore(firstSeq)
  }

  /** @inheritdoc */
  protected override async * follow(
    request: ClientSessionPageRequest,
    signal: AbortSignal,
  ): AsyncIterable<RemoteJournalFrame<
    SessionHistoryRecord, number, SessionJournalPage, SessionAssistantStreamFrame
  >> {
    const traceEnabled = isClientNavTraceEnabled()
    const navigationId = traceEnabled ? mintNavigationId('read') : undefined
    const clientRequestSentAt = traceEnabled ? Date.now() : 0
    const clientPerfStartMs = traceEnabled ? performance.now() : 0
    const useBoundedRead = hasOwnRemoteMethod(this.remote.session, 'readOpen')
      && resolveSessionReadMode(this.address) !== 'legacyFollow'

    if (useBoundedRead) {
      let assistantRevision: number | undefined
      const fromCursor = this.initialCursor
      this.initialCursor = undefined
      for await (const frame of this.remote.session.readOpen!({
        address: this.address,
        anchor: { kind: 'tail' },
        budget: DEFAULT_READ_BUDGET,
        assistantStream: true,
        ...this.repairRequest(request),
        ...(fromCursor === undefined ? {} : { fromCursor }),
        ...(navigationId === undefined ? {} : { navigationId, trace: true }),
      }, signal)) {
        if (frame.type === 'baseline') {
          // An unchanged readOpen acknowledges the existing page without repeating its records.
          // Reconstruct the window before the journal checks continuity and the requested end cursor.
          const records = fromCursor === frame.cursor && frame.page.records.length === 0
            ? this.initialRecords ?? frame.page.records : frame.page.records
          this.initialRecords = undefined
          for (const record of records) assertSessionWireEvent(record.event)
          if (frame.assistantStream === undefined) {
            throw new RemoteError(
              'gateway/internal',
              'session assistant stream omitted its opted-in opening baseline',
              {},
            )
          }
          if (traceEnabled && navigationId !== undefined) {
            recordClientNavTrace(buildClientNavTraceEntry({
              navigationId,
              sessionId: frame.header.id,
              endpoint: 'session/readOpen',
              clientRequestSentAt,
              clientPerfStartMs,
              ...(frame.trace === undefined ? {} : { host: frame.trace }),
            }))
          }
          assistantRevision = frame.assistantStream.revision
          yield {
            type: 'opened',
            cursor: frame.cursor,
            page: {
              records,
              hasMore: frame.page.hasMore,
              projections: frame.projections,
              assistantStream: frame.assistantStream,
            },
          }
          continue
        }
        if (frame.type === 'assistant-stream') {
          const expected = (assistantRevision ?? 0) + 1
          if (frame.frame.revision !== expected) {
            throw new RemoteStreamCarrierError(
              `session assistant stream skipped revision ${String(expected)}`,
            )
          }
          assistantRevision = frame.frame.revision
          yield { type: 'notification', notification: frame.frame }
          continue
        }
        assertSessionWireEvent(frame.event)
        yield { type: 'entry', entry: frame }
      }
      return
    }

    let assistantRevision: number | undefined
    for await (const frame of this.remote.session.follow({
      address: this.address,
      activate: false,
      assistantStream: true,
      ...this.repairRequest(request),
      ...(navigationId === undefined ? {} : { navigationId, trace: true }),
    }, signal)) {
      if (frame.type === 'snapshot') {
        for (const record of frame.records) assertSessionWireEvent(record.event)
        if (frame.assistantStream === undefined) {
          throw new RemoteError(
            'gateway/internal',
            'session assistant stream omitted its opted-in opening baseline',
            {},
          )
        }
        if (traceEnabled && navigationId !== undefined) {
          recordClientNavTrace(buildClientNavTraceEntry({
            navigationId,
            sessionId: frame.header.id,
            endpoint: 'session/follow',
            clientRequestSentAt,
            clientPerfStartMs,
            ...(frame.trace === undefined ? {} : { host: frame.trace }),
          }))
        }
        assistantRevision = frame.assistantStream.revision
        yield {
          type: 'opened',
          cursor: frame.cursor,
          page: {
            records: frame.records,
            hasMore: frame.hasMore,
            projections: frame.projections,
            assistantStream: frame.assistantStream,
          },
        }
        continue
      }
      if (frame.type === 'assistant-stream') {
        const expected = (assistantRevision ?? 0) + 1
        if (frame.frame.revision !== expected) {
          throw new RemoteStreamCarrierError(
            `session assistant stream skipped revision ${String(expected)}`,
          )
        }
        assistantRevision = frame.frame.revision
        yield { type: 'notification', notification: frame.frame }
        continue
      }
      assertSessionWireEvent(frame.event)
      yield { type: 'entry', entry: frame }
    }
  }

  /** @inheritdoc */
  protected override async readPage(
    request: ClientSessionPageRequest,
    throughSeq: number,
    signal: AbortSignal,
  ): Promise<SessionJournalPage> {
    const buffered = this.buffered.records
    // Only a page before the window reads the buffer; a gap repair without beforeSeq reads the Host.
    if (request.beforeSeq !== undefined && buffered.length > 0) {
      const start = tailPageStart(buffered, request.turnWindow)
      this.buffered.records = buffered.slice(0, start)
      return { records: buffered.slice(start), hasMore: start > 0 || this.buffered.hostHasMore }
    }
    const useBoundedPage = hasOwnRemoteMethod(this.remote.session, 'readPage')
      && resolveSessionReadMode(this.address) !== 'legacyFollow'
    if (useBoundedPage) {
      const traceEnabled = isClientNavTraceEnabled()
      const navigationId = traceEnabled ? mintNavigationId('page') : undefined
      const clientRequestSentAt = traceEnabled ? Date.now() : 0
      const clientPerfStartMs = traceEnabled ? performance.now() : 0
      const result = await this.remote.session.readPage!(
        {
          address: this.address,
          throughSeq,
          budget: DEFAULT_READ_BUDGET,
          ...request,
          ...(navigationId === undefined ? {} : { navigationId, trace: true }),
        },
        signal,
      )
      if (!result.ok) throw result.error
      if (traceEnabled && navigationId !== undefined) {
        recordClientNavTrace(buildClientNavTraceEntry({
          navigationId,
          sessionId: addressSessionId(this.address) as SessionAddress extends { sessionId: infer S } ? S : never,
          endpoint: 'session/readPage',
          clientRequestSentAt,
          clientPerfStartMs,
          ...(result.value.trace === undefined ? {} : { host: result.value.trace }),
        }))
      }
      for (const record of result.value.records) assertSessionWireEvent(record.event)
      return { records: result.value.records, hasMore: result.value.hasMore }
    }
    const result = await this.remote.session.page(
      { address: this.address, throughSeq, ...request },
      signal,
    )
    if (!result.ok) throw result.error
    for (const record of result.value.records) assertSessionWireEvent(record.event)
    return result.value
  }

  /** @inheritdoc */
  protected override repairRequest(
    request: ClientSessionPageRequest,
  ): ClientSessionPageRequest {
    return {
      ...(request.maxMessages === undefined ? {} : { maxMessages: request.maxMessages }),
      ...(request.turnWindow === undefined ? {} : { turnWindow: request.turnWindow }),
    }
  }
}
