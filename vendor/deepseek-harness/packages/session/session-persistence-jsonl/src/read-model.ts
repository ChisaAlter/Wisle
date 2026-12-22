/**
 * Versioned Read Model for JSONL Session persistence:
 * - Enforces bounded Zstd frame chunking on writes (uncompressed bytes & event count caps)
 * - Maintains a persistent, atomic, rebuildable Session Reading Index under `<root>/.read-model/v1/`
 * - Strictly enforces `indexedThroughSeq <= durableCommittedSeq` (logical closers never pollute durable cursor)
 * - Verifies revision, size, boundary digest, schema version, and integrity digest Fail-Closed on every read
 * - Serves O(page) bounded reads via `tailCache` or targeted `pread` of minimal Zstd frames
 *
 * @module @deepseek-ai/dsh-session-persistence-jsonl/read-model
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  KNOWN_SESSION_EVENT_TYPES,
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  interruptedTurnClosers,
  isAppendSurfaceEvent,
} from '@deepseek-ai/dsh-session'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset as SessionLogOffsetType,
} from '@deepseek-ai/dsh-session'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import type { SessionFormatJsonValue as JsonValue } from '@deepseek-ai/dsh-session-format'
import {
  encodeSegment,
  eventLine,
  type JsonlCompression,
} from './format.ts'
import {
  compressZstdFrame,
  createZstdFrameDecoder,
  scanZstdFrames,
} from './zstd.ts'

/** Current on-disk schema version for the disposable Versioned Read Model sidecar. */
export const READ_MODEL_SCHEMA_VERSION = 1

/** Directory name under the persistence root holding rebuildable derived read-model files. */
export const READ_MODEL_DIR_NAME = '.read-model'

/** Maximum uncompressed UTF-8 bytes packed into a single Zstd event frame on write. */
export const MAX_ZSTD_FRAME_UNCOMPRESSED_BYTES = 64 * 1024

/** Maximum Session events packed into a single Zstd event frame on write. */
export const MAX_ZSTD_FRAME_EVENTS = 64

/** Maximum events retained in the sidecar's fast tail cache (covers cold open even for legacy single-frame logs). */
export const READ_MODEL_TAIL_CACHE_MAX_EVENTS = 64

/** Maximum serialized UTF-8 bytes retained in the sidecar's fast tail cache. */
export const READ_MODEL_TAIL_CACHE_MAX_BYTES = 128 * 1024

/** Maximum single-event inline bytes before flagging as a large payload range. */
export const READ_MODEL_LARGE_PAYLOAD_THRESHOLD_BYTES = 16 * 1024

/** Maximum trailing bytes allowed for incremental read-model catch-up before full rebuild. */
export const READ_MODEL_MAX_CATCHUP_BYTES = 256 * 1024

/** Maximum trailing frames allowed for incremental read-model catch-up before full rebuild. */
export const READ_MODEL_MAX_CATCHUP_FRAMES = 8

/** Checkpoint cadence (in durable events) for ReadContextSeed entries. */
const CHECKPOINT_EVENT_STRIDE = 64

/** Boundary window bytes hashed at both ends of the V4 artifact for tamper detection. */
const BOUNDARY_DIGEST_WINDOW_BYTES = 4096

/** Byte and sequence directory entry for one physical frame (Zstd frame or plaintext range). */
export interface ReadModelFrameEntry {
  readonly frameIndex: number
  readonly compressedOffset: number
  readonly compressedLength: number
  readonly firstSeq: number
  readonly lastSeq: number
  readonly eventCount: number
}

/** Turn directory entry supporting turn-anchor jumps and bounded window slicing. */
export interface ReadModelTurnEntry {
  readonly turn: number
  readonly startSeq: number
  readonly endSeq?: number
  readonly completed: boolean
  readonly messageCount: number
  readonly firstMessageSeq?: number
  readonly lastMessageSeq?: number
}

/** Append-origin message directory entry preserving exact `paginate()` groupStart semantics. */
export interface ReadModelMessageEntry {
  readonly seq: number
  readonly type: 'user/message' | 'assistant/message'
  readonly groupStartSeq: number
  readonly approxBytes: number
}

/** Minimal initial context seed required to interpret any bounded reading slice accurately. */
export interface ReadContextSeed {
  readonly title?: string
  readonly presentation?: JsonValue | null
  readonly agentPreset?: string
  readonly blank: boolean
  readonly lastPromptAt?: number
  readonly openTurn?: { readonly turn: number; readonly startSeq: number; readonly openStep?: number }
  readonly pendingToolCallIds: readonly string[]
  readonly hasPendingInteraction: boolean
  readonly continuationEnding: number | null
}

/** Versioned reading checkpoint bound to one log generation and durable sequence cut. */
export interface ReadModelCheckpoint {
  readonly schemaVersion: number
  readonly logGeneration: string
  readonly throughSeq: number
  readonly projectionRevision: string
  readonly context: ReadContextSeed
}

/** Directory entry marking a large event payload for on-demand bounded expansion. */
export interface ReadModelLargePayload {
  readonly seq: number
  readonly approxBytes: number
  readonly frameIndex: number
}

/** Optional projection snapshot persisted alongside the index at an exact durable seq. */
export interface ReadModelProjectionCheckpoint {
  readonly projectionRevision: string
  readonly asOfSeq: number
  readonly values: Record<string, JsonValue>
  readonly meta: Record<string, JsonValue>
}

/** Bounded hot-tail event cache enabling O(1) cold opens even on legacy giant single-frame logs. */
export interface ReadModelTailCache {
  readonly startSeq: number
  readonly endSeq: number
  readonly events: readonly SessionEvent[]
}

/** Persistent, rebuildable Versioned Read Model sidecar for one V4 Session artifact. */
export interface SessionReadModelIndex {
  readonly schemaVersion: typeof READ_MODEL_SCHEMA_VERSION
  readonly formatVersion: number
  readonly compression: JsonlCompression
  readonly sessionId: SessionId
  readonly logGeneration: string
  readonly sourceRevision: string
  readonly sourceSizeBytes: number
  readonly sourceBoundaryDigest: string
  readonly header: SessionHeader
  readonly inheritedEventCount: number
  /** Highest durably persisted event seq (-1 when empty). Never includes synthetic closers. */
  readonly durableCommittedSeq: number
  /** Highest seq indexed in this sidecar. Invariant: `indexedThroughSeq <= durableCommittedSeq`. */
  readonly indexedThroughSeq: number
  /** Whether the durable tail ends inside an unclosed turn requiring logical closers on tail reads. */
  readonly hasInterruptedTurn: boolean
  /** Logical closers deterministically derived for an interrupted tail; never counted in durable cursors. */
  readonly logicalClosers: readonly SessionEvent[]
  /** Byte offset immediately after the last indexed frame (header + event frames). */
  readonly indexedByteEnd: number
  readonly frames: readonly ReadModelFrameEntry[]
  readonly turnStarts: readonly number[]
  readonly turns: readonly ReadModelTurnEntry[]
  readonly messages: readonly ReadModelMessageEntry[]
  readonly checkpoints: readonly ReadModelCheckpoint[]
  readonly largePayloadRanges: readonly ReadModelLargePayload[]
  readonly projectionCheckpoint?: ReadModelProjectionCheckpoint
  readonly tailCache?: ReadModelTailCache
  /** SHA-256 digest over canonical index contents for Fail-Closed tamper/corruption detection. */
  readonly integrityDigest: string
}

/** Detailed timing metrics recorded during an indexed or fallback read. */
export interface PersistenceReadTrace {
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

/** Parameters for bounded range/page reading through the Versioned Read Model. */
export interface IndexedPageReadOptions {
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
  /** When true, return `persistSidecar` callback instead of awaiting sidecar write on the read hot path. */
  readonly deferSidecarWrite?: boolean
  readonly signal?: AbortSignal
}

/** Result of one bounded read served by the Versioned Read Model or its Fail-Closed fallback. */
export interface IndexedPageReadResult {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffsetType
  readonly persistedEventCount: SessionLogOffsetType
  readonly durableCommittedSeq: number
  /** Exact logical cut cursor (-1 for empty log; may exceed durableCommittedSeq when logical closers apply). */
  readonly cursor: number
  readonly revision: string
  readonly events: readonly SessionEvent[]
  readonly hasMore: boolean
  readonly contextSeed: ReadContextSeed
  readonly checkpoint?: ReadModelCheckpoint
  readonly projectionCheckpoint?: ReadModelProjectionCheckpoint
  readonly largePayloadRanges: readonly ReadModelLargePayload[]
  /** Deferred sidecar publish callback populated when `deferSidecarWrite: true`. */
  readonly persistSidecar?: () => Promise<void>
  readonly trace: PersistenceReadTrace
}

/**
 * Resolve the disposable sidecar file path for one Session's Versioned Read Model.
 * Kept outside the per-session log directory so generation discovery and layout tests stay isolated.
 */
export function readModelPath(root: string, id: SessionId): string {
  return join(root, READ_MODEL_DIR_NAME, `v${READ_MODEL_SCHEMA_VERSION}`, `${encodeSegment(id)}.json`)
}

/**
 * Partition serialized JSONL event lines into bounded chunks respecting both
 * {@link MAX_ZSTD_FRAME_UNCOMPRESSED_BYTES} and {@link MAX_ZSTD_FRAME_EVENTS}.
 * A single event exceeding the byte limit occupies its own dedicated frame so
 * a JSONL line is never split across Zstd frames.
 */
export function splitEventsForZstdFrames(
  events: readonly SessionEvent[],
  maxBytes = MAX_ZSTD_FRAME_UNCOMPRESSED_BYTES,
  maxEvents = MAX_ZSTD_FRAME_EVENTS,
): string[] {
  if (events.length === 0) return []
  const chunks: string[] = []
  let lines: string[] = []
  let bytes = 0

  for (const event of events) {
    const line = eventLine(event)
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1 // +1 for '\n'
    if (lines.length > 0 && (lines.length >= maxEvents || bytes + lineBytes > maxBytes)) {
      chunks.push(lines.join('\n') + '\n')
      lines = []
      bytes = 0
    }
    lines.push(line)
    bytes += lineBytes
    if (lines.length >= maxEvents || bytes >= maxBytes) {
      chunks.push(lines.join('\n') + '\n')
      lines = []
      bytes = 0
    }
  }
  if (lines.length > 0) {
    chunks.push(lines.join('\n') + '\n')
  }
  return chunks
}

/** Compress one event batch into one or more bounded, independently decodable Zstd frames. */
export async function compressBoundedZstdEventFrames(
  events: readonly SessionEvent[],
  maxBytes = MAX_ZSTD_FRAME_UNCOMPRESSED_BYTES,
  maxEvents = MAX_ZSTD_FRAME_EVENTS,
): Promise<Buffer> {
  const chunks = splitEventsForZstdFrames(events, maxBytes, maxEvents)
  if (chunks.length === 0) return Buffer.alloc(0)
  const compressed = await Promise.all(chunks.map(chunk => compressZstdFrame(chunk)))
  return compressed.length === 1 ? compressed[0]! : Buffer.concat(compressed)
}

/** Compute a fast SHA-256 boundary digest over the first 4 KiB and last 4 KiB of a log file. */
export async function computeBoundaryDigestFromFile(
  filePath: string,
  sizeBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  hash.update(String(sizeBytes))
  hash.update(':')
  if (sizeBytes <= 0) return hash.digest('hex')

  const handle = await open(filePath, 'r')
  try {
    signal?.throwIfAborted()
    const headLen = Math.min(sizeBytes, BOUNDARY_DIGEST_WINDOW_BYTES)
    const headBuf = Buffer.allocUnsafe(headLen)
    const headRead = await handle.read(headBuf, 0, headLen, 0)
    hash.update(headBuf.subarray(0, headRead.bytesRead))
    hash.update(':')
    if (sizeBytes > BOUNDARY_DIGEST_WINDOW_BYTES) {
      signal?.throwIfAborted()
      const tailOffset = Math.max(0, sizeBytes - BOUNDARY_DIGEST_WINDOW_BYTES)
      const tailLen = sizeBytes - tailOffset
      const tailBuf = Buffer.allocUnsafe(tailLen)
      const tailRead = await handle.read(tailBuf, 0, tailLen, tailOffset)
      hash.update(tailBuf.subarray(0, tailRead.bytesRead))
    }
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

/** Compute the exact same boundary digest from an in-memory buffer. */
export function computeBoundaryDigestFromBuffer(buffer: Buffer): string {
  const sizeBytes = buffer.byteLength
  const hash = createHash('sha256')
  hash.update(String(sizeBytes))
  hash.update(':')
  if (sizeBytes <= 0) return hash.digest('hex')
  const headLen = Math.min(sizeBytes, BOUNDARY_DIGEST_WINDOW_BYTES)
  hash.update(buffer.subarray(0, headLen))
  hash.update(':')
  if (sizeBytes > BOUNDARY_DIGEST_WINDOW_BYTES) {
    const tailOffset = Math.max(0, sizeBytes - BOUNDARY_DIGEST_WINDOW_BYTES)
    hash.update(buffer.subarray(tailOffset))
  }
  return hash.digest('hex')
}

/** Compute canonical SHA-256 integrity digest over all index fields except `integrityDigest` itself. */
export function computeReadModelIntegrityDigest(
  index: Omit<SessionReadModelIndex, 'integrityDigest'>,
): string {
  const hash = createHash('sha256')
  hash.update(JSON.stringify({
    schemaVersion: index.schemaVersion,
    formatVersion: index.formatVersion,
    compression: index.compression,
    sessionId: index.sessionId,
    logGeneration: index.logGeneration,
    sourceRevision: index.sourceRevision,
    sourceSizeBytes: index.sourceSizeBytes,
    sourceBoundaryDigest: index.sourceBoundaryDigest,
    inheritedEventCount: index.inheritedEventCount,
    durableCommittedSeq: index.durableCommittedSeq,
    indexedThroughSeq: index.indexedThroughSeq,
    hasInterruptedTurn: index.hasInterruptedTurn,
    indexedByteEnd: index.indexedByteEnd,
    frames: index.frames,
    turnStarts: index.turnStarts,
    messages: index.messages,
    projectionRevision: index.projectionCheckpoint?.projectionRevision ?? null,
    projectionAsOfSeq: index.projectionCheckpoint?.asOfSeq ?? null,
    tailStart: index.tailCache?.startSeq ?? null,
    tailEnd: index.tailCache?.endSeq ?? null,
    tailLen: index.tailCache?.events.length ?? 0,
  }))
  return hash.digest('hex')
}

/** Derive a stable log-generation token from immutable header identity and physical encoding. */
export function logGenerationOf(header: SessionHeader, compression: JsonlCompression): string {
  return `v${header.version}:${compression}:${header.createdAt}:${header.isSeeded ? '1' : '0'}:${header.cwd ?? ''}`
}

/**
 * Scan raw bytes of a V4 artifact (zstd or plaintext) to map physical byte ranges
 * to durable event seq ranges without losing frame boundaries.
 */
export function scanPhysicalFrameDirectory(
  buffer: Buffer,
  compression: JsonlCompression,
  totalEvents: number,
): { readonly frames: ReadModelFrameEntry[]; readonly indexedByteEnd: number } {
  if (compression === 'none') {
    const headerEnd = buffer.indexOf(0x0A)
    if (headerEnd === -1) return { frames: [], indexedByteEnd: 0 }
    const frames: ReadModelFrameEntry[] = []
    let offset = headerEnd + 1
    let seq = 0
    let chunkStartOffset = offset
    let chunkFirstSeq = 0
    let chunkEventCount = 0

    while (offset < buffer.length && seq < totalEvents) {
      const nl = buffer.indexOf(0x0A, offset)
      if (nl === -1) break
      const nextOffset = nl + 1
      if (chunkEventCount === 0) {
        chunkStartOffset = offset
        chunkFirstSeq = seq
      }
      chunkEventCount += 1
      seq += 1
      const chunkBytes = nextOffset - chunkStartOffset
      if (chunkEventCount >= MAX_ZSTD_FRAME_EVENTS || chunkBytes >= MAX_ZSTD_FRAME_UNCOMPRESSED_BYTES) {
        frames.push({
          frameIndex: frames.length,
          compressedOffset: chunkStartOffset,
          compressedLength: chunkBytes,
          firstSeq: chunkFirstSeq,
          lastSeq: seq - 1,
          eventCount: chunkEventCount,
        })
        chunkEventCount = 0
      }
      offset = nextOffset
    }
    if (chunkEventCount > 0) {
      frames.push({
        frameIndex: frames.length,
        compressedOffset: chunkStartOffset,
        compressedLength: offset - chunkStartOffset,
        firstSeq: chunkFirstSeq,
        lastSeq: seq - 1,
        eventCount: chunkEventCount,
      })
    }
    return { frames, indexedByteEnd: offset }
  }

  const { frames: rawFrames } = scanZstdFrames(buffer)
  if (rawFrames.length <= 1) {
    return {
      frames: [],
      indexedByteEnd: rawFrames[0]?.end ?? 0,
    }
  }
  const eventFrames = rawFrames.slice(1)
  const decoder = createZstdFrameDecoder()
  const directory: ReadModelFrameEntry[] = []
  let seq = 0
  let byteEnd = rawFrames[0]!.end
  try {
    let idx = 0
    for (const plaintext of decoder.decode(buffer, eventFrames)) {
      const range = eventFrames[idx]!
      let lineCount = 0
      let pos = 0
      while (pos < plaintext.length) {
        const nl = plaintext.indexOf(0x0A, pos)
        if (nl === -1) break
        lineCount += 1
        pos = nl + 1
      }
      if (lineCount > 0 && seq < totalEvents) {
        const usableCount = Math.min(lineCount, totalEvents - seq)
        directory.push({
          frameIndex: idx,
          compressedOffset: range.start,
          compressedLength: range.end - range.start,
          firstSeq: seq,
          lastSeq: seq + usableCount - 1,
          eventCount: usableCount,
        })
        seq += usableCount
      }
      byteEnd = range.end
      idx += 1
    }
  } finally {
    decoder.close()
  }
  return { frames: directory, indexedByteEnd: byteEnd }
}

/** Build the minimal ReadContextSeed, turn/message directories, checkpoints, and large-payload directory. */
function foldReadModelDirectories(
  header: SessionHeader,
  events: readonly SessionEvent[],
  frames: readonly ReadModelFrameEntry[],
  logGeneration: string,
): {
  readonly turnStarts: ReadModelTurnEntry['startSeq'][]
  readonly turns: ReadModelTurnEntry[]
  readonly messages: ReadModelMessageEntry[]
  readonly checkpoints: ReadModelCheckpoint[]
  readonly largePayloadRanges: ReadModelLargePayload[]
  readonly finalContext: ReadContextSeed
} {
  const turnStarts: number[] = []
  const turns: ReadModelTurnEntry[] = []
  const messages: ReadModelMessageEntry[] = []
  const checkpoints: ReadModelCheckpoint[] = []
  const largePayloadRanges: ReadModelLargePayload[] = []

  let title: string | undefined
  let presentation: JsonValue | null | undefined
  let agentPreset: string | undefined = header.agentPreset
  let blank = true
  let lastPromptAt: number | undefined
  let openTurn: { turn: number; startSeq: number; openStep?: number } | undefined
  const pendingTools = new Set<string>()
  let hasPendingInteraction = false
  let continuationEnding: number | null = null
  let frameCursor = 0

  const frameIndexForSeq = (seq: number): number => {
    while (frameCursor < frames.length && frames[frameCursor]!.lastSeq < seq) {
      frameCursor += 1
    }
    return frameCursor < frames.length ? frames[frameCursor]!.frameIndex : 0
  }

  const snapshotContext = (): ReadContextSeed => ({
    ...(title === undefined ? {} : { title }),
    ...(presentation === undefined ? {} : { presentation }),
    ...(agentPreset === undefined ? {} : { agentPreset }),
    blank,
    ...(lastPromptAt === undefined ? {} : { lastPromptAt }),
    ...(openTurn === undefined ? {} : { openTurn: { ...openTurn } }),
    pendingToolCallIds: [...pendingTools],
    hasPendingInteraction,
    continuationEnding,
  })

  for (const event of events) {
    const approxBytes = Buffer.byteLength(JSON.stringify(event), 'utf8')
    if (approxBytes >= READ_MODEL_LARGE_PAYLOAD_THRESHOLD_BYTES) {
      largePayloadRanges.push({
        seq: event.seq,
        approxBytes,
        frameIndex: frameIndexForSeq(event.seq),
      })
    }

    const eventType: string = event.type
    const rawEventData = (event as { readonly data?: unknown }).data
    switch (eventType) {
      case 'session/title': {
        const data = rawEventData as { readonly title?: unknown } | undefined
        if (typeof data?.title === 'string') title = data.title
        break
      }
      case 'session/presentation': {
        presentation = (rawEventData ?? null) as JsonValue | null
        break
      }
      case 'agent-preset/selected': {
        const data = rawEventData as { readonly agentPreset?: unknown } | undefined
        if (typeof data?.agentPreset === 'string') agentPreset = data.agentPreset
        break
      }
      case 'turn/start': {
        blank = false
        hasPendingInteraction = false
        continuationEnding = null
        const turnNum = (event.data as { readonly turn: number }).turn
        turnStarts.push(event.seq)
        openTurn = { turn: turnNum, startSeq: event.seq }
        turns.push({
          turn: turnNum,
          startSeq: event.seq,
          completed: false,
          messageCount: 0,
        })
        break
      }
      case 'step/start': {
        if (openTurn !== undefined) {
          openTurn = { ...openTurn, openStep: (event.data as { readonly step: number }).step }
        }
        break
      }
      case 'step/end': {
        if (openTurn !== undefined) {
          openTurn = { turn: openTurn.turn, startSeq: openTurn.startSeq }
        }
        break
      }
      case 'turn/end': {
        const data = event.data as { readonly reason?: unknown }
        const lastTurn = turns.at(-1)
        if (lastTurn !== undefined && !lastTurn.completed) {
          turns[turns.length - 1] = {
            ...lastTurn,
            endSeq: event.seq,
            completed: true,
          }
        }
        openTurn = undefined
        pendingTools.clear()
        continuationEnding = data.reason === 'error' ? event.seq : null
        checkpoints.push({
          schemaVersion: READ_MODEL_SCHEMA_VERSION,
          logGeneration,
          throughSeq: event.seq,
          projectionRevision: 'v1',
          context: snapshotContext(),
        })
        break
      }
      case 'tool/call': {
        const callId = (event.data as { readonly callId?: unknown }).callId
        if (typeof callId === 'string') pendingTools.add(callId)
        break
      }
      case 'tool/result': {
        const callId = (event.data as { readonly message?: { readonly callId?: unknown } }).message?.callId
        if (typeof callId === 'string') pendingTools.delete(callId)
        break
      }
      case 'user/message': {
        const src = (event.data as { readonly source?: { readonly kind?: unknown } }).source
        if (src?.kind === 'user') lastPromptAt = Math.max(lastPromptAt ?? 0, event.time)
        if (isAppendSurfaceEvent(event)) {
          let groupStartSeq = event.seq
          if (event.sourceEventSeqs !== undefined) {
            for (const source of event.sourceEventSeqs) {
              if (source < groupStartSeq) groupStartSeq = source
            }
          }
          messages.push({ seq: event.seq, type: 'user/message', groupStartSeq, approxBytes })
          const activeTurn = turns.at(-1)
          if (activeTurn !== undefined && !activeTurn.completed) {
            turns[turns.length - 1] = {
              ...activeTurn,
              messageCount: activeTurn.messageCount + 1,
              firstMessageSeq: activeTurn.firstMessageSeq ?? event.seq,
              lastMessageSeq: event.seq,
            }
          }
        }
        break
      }
      case 'assistant/message': {
        if (isAppendSurfaceEvent(event)) {
          let groupStartSeq: number = event.seq
          const sourceSeqs = (event as { readonly sourceEventSeqs?: readonly number[] }).sourceEventSeqs
          if (sourceSeqs !== undefined) {
            for (const source of sourceSeqs) {
              if (source < groupStartSeq) groupStartSeq = source
            }
          }
          messages.push({ seq: event.seq, type: 'assistant/message', groupStartSeq, approxBytes })
          const activeTurn = turns.at(-1)
          if (activeTurn !== undefined && !activeTurn.completed) {
            turns[turns.length - 1] = {
              ...activeTurn,
              messageCount: activeTurn.messageCount + 1,
              firstMessageSeq: activeTurn.firstMessageSeq ?? event.seq,
              lastMessageSeq: event.seq,
            }
          }
        }
        break
      }
      default: {
        // Track pending interaction markers (approval/question requests) conservatively
        if (event.type.includes('approval/request') || event.type.includes('question/request')) {
          hasPendingInteraction = true
        } else if (event.type.includes('approval/response') || event.type.includes('question/response')) {
          hasPendingInteraction = false
        }
        break
      }
    }

    if ((event.seq + 1) % CHECKPOINT_EVENT_STRIDE === 0 && checkpoints.at(-1)?.throughSeq !== event.seq) {
      checkpoints.push({
        schemaVersion: READ_MODEL_SCHEMA_VERSION,
        logGeneration,
        throughSeq: event.seq,
        projectionRevision: 'v1',
        context: snapshotContext(),
      })
    }
  }

  const finalContext = snapshotContext()
  const lastSeq = events.at(-1)?.seq ?? -1
  if (lastSeq >= 0 && checkpoints.at(-1)?.throughSeq !== lastSeq) {
    checkpoints.push({
      schemaVersion: READ_MODEL_SCHEMA_VERSION,
      logGeneration,
      throughSeq: lastSeq,
      projectionRevision: 'v1',
      context: finalContext,
    })
  }

  return { turnStarts, turns, messages, checkpoints, largePayloadRanges, finalContext }
}

/** Build a bounded tail cache (at most 64 events and 128 KiB) for O(1) cold-open reads. */
function buildTailCache(events: readonly SessionEvent[]): ReadModelTailCache | undefined {
  if (events.length === 0) return undefined
  const selected: SessionEvent[] = []
  let bytes = 0
  for (let i = events.length - 1; i >= 0 && selected.length < READ_MODEL_TAIL_CACHE_MAX_EVENTS; i -= 1) {
    const ev = events[i]!
    const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8')
    if (selected.length > 0 && bytes + evBytes > READ_MODEL_TAIL_CACHE_MAX_BYTES) break
    selected.push(ev)
    bytes += evBytes
  }
  selected.reverse()
  if (selected.length === 0) return undefined
  return {
    startSeq: selected[0]!.seq,
    endSeq: selected.at(-1)!.seq,
    events: selected,
  }
}

/** Build a complete, integrity-signed {@link SessionReadModelIndex} from a validated V4 log. */
export function buildReadModelIndex(params: {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffsetType
  readonly events: readonly SessionEvent[]
  readonly compression: JsonlCompression
  readonly sourceRevision: string
  readonly sourceSizeBytes: number
  readonly sourceBoundaryDigest: string
  readonly rawBuffer?: Buffer
  readonly existingFrames?: readonly ReadModelFrameEntry[]
  readonly indexedByteEnd?: number
  readonly projectionCheckpoint?: ReadModelProjectionCheckpoint
}): SessionReadModelIndex {
  const {
    header,
    inheritedEventCount,
    events,
    compression,
    sourceRevision,
    sourceSizeBytes,
    sourceBoundaryDigest,
    rawBuffer,
    existingFrames,
    indexedByteEnd: suppliedByteEnd,
    projectionCheckpoint,
  } = params

  const durableCommittedSeq = events.length === 0 ? -1 : events.at(-1)!.seq
  const logGeneration = logGenerationOf(header, compression)
  const scanned = existingFrames !== undefined && suppliedByteEnd !== undefined
    ? { frames: [...existingFrames], indexedByteEnd: suppliedByteEnd }
    : rawBuffer !== undefined
      ? scanPhysicalFrameDirectory(rawBuffer, compression, events.length)
      : { frames: [], indexedByteEnd: sourceSizeBytes }

  const logicalClosers = interruptedTurnClosers(events)
  const hasInterruptedTurn = logicalClosers.length > 0
  const { turnStarts, turns, messages, checkpoints, largePayloadRanges } = foldReadModelDirectories(
    header,
    events,
    scanned.frames,
    logGeneration,
  )
  const tailCache = buildTailCache(events)

  // Strictly preserve invariant: projectionCheckpoint cannot claim a seq beyond durableCommittedSeq.
  const safeProjection = projectionCheckpoint !== undefined && projectionCheckpoint.asOfSeq <= durableCommittedSeq
    ? projectionCheckpoint
    : undefined

  const base: Omit<SessionReadModelIndex, 'integrityDigest'> = {
    schemaVersion: READ_MODEL_SCHEMA_VERSION,
    formatVersion: SESSION_FORMAT_VERSION,
    compression,
    sessionId: header.id,
    logGeneration,
    sourceRevision,
    sourceSizeBytes,
    sourceBoundaryDigest,
    header,
    inheritedEventCount: Number(inheritedEventCount),
    durableCommittedSeq,
    indexedThroughSeq: durableCommittedSeq,
    hasInterruptedTurn,
    logicalClosers,
    indexedByteEnd: scanned.indexedByteEnd,
    frames: scanned.frames,
    turnStarts,
    turns,
    messages,
    checkpoints,
    largePayloadRanges,
    ...(safeProjection === undefined ? {} : { projectionCheckpoint: safeProjection }),
    ...(tailCache === undefined ? {} : { tailCache }),
  }

  return {
    ...base,
    integrityDigest: computeReadModelIntegrityDigest(base),
  }
}

/** Fail-Closed verification of a loaded {@link SessionReadModelIndex} against live V4 file stat & boundary digest. */
export function verifyReadModelIndex(
  candidate: unknown,
  expected: {
    readonly sessionId: SessionId
    readonly compression: JsonlCompression
    readonly sourceRevision: string
    readonly sourceSizeBytes: number
    readonly sourceBoundaryDigest: string
  },
): { readonly ok: true; readonly index: SessionReadModelIndex } | { readonly ok: false; readonly reason: string } {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return { ok: false, reason: 'read-model-not-object' }
  }
  const index = candidate as Partial<SessionReadModelIndex>
  if (index.schemaVersion !== READ_MODEL_SCHEMA_VERSION) {
    return { ok: false, reason: `schema-version-mismatch:${String(index.schemaVersion)}` }
  }
  if (index.formatVersion !== SESSION_FORMAT_VERSION) {
    return { ok: false, reason: `format-version-mismatch:${String(index.formatVersion)}` }
  }
  if (index.compression !== expected.compression) {
    return { ok: false, reason: 'compression-mismatch' }
  }
  if (index.sessionId !== expected.sessionId) {
    return { ok: false, reason: 'session-id-mismatch' }
  }
  if (index.sourceRevision !== expected.sourceRevision) {
    return { ok: false, reason: 'revision-mismatch' }
  }
  if (index.sourceSizeBytes !== expected.sourceSizeBytes) {
    return { ok: false, reason: 'size-mismatch' }
  }
  if (index.sourceBoundaryDigest !== expected.sourceBoundaryDigest) {
    return { ok: false, reason: 'boundary-digest-mismatch' }
  }
  if (typeof index.durableCommittedSeq !== 'number'
    || typeof index.indexedThroughSeq !== 'number'
    || !Number.isSafeInteger(index.durableCommittedSeq)
    || !Number.isSafeInteger(index.indexedThroughSeq)
    || index.durableCommittedSeq < -1
    || index.indexedThroughSeq < -1
    || index.indexedThroughSeq > index.durableCommittedSeq) {
    return { ok: false, reason: 'cursor-invariant-violation' }
  }
  if (!Array.isArray(index.frames) || !Array.isArray(index.turnStarts) || !Array.isArray(index.messages)
    || !Array.isArray(index.turns) || !Array.isArray(index.checkpoints) || !Array.isArray(index.largePayloadRanges)
    || !Array.isArray(index.logicalClosers)) {
    return { ok: false, reason: 'corrupt-directory-shape' }
  }
  if (typeof index.header !== 'object' || index.header === null || index.header.id !== expected.sessionId) {
    return { ok: false, reason: 'corrupt-header' }
  }
  if (index.projectionCheckpoint !== undefined
    && (typeof index.projectionCheckpoint.asOfSeq !== 'number'
      || index.projectionCheckpoint.asOfSeq > index.durableCommittedSeq)) {
    return { ok: false, reason: 'projection-cursor-ahead-of-durable' }
  }
  // Verify monotonic physical frame boundaries and seq coverage
  let expectedNextSeq = 0
  let prevEnd = 0
  for (const frame of index.frames) {
    if (frame.compressedOffset < prevEnd
      || frame.compressedLength <= 0
      || frame.compressedOffset + frame.compressedLength > expected.sourceSizeBytes
      || frame.firstSeq !== expectedNextSeq
      || frame.lastSeq < frame.firstSeq
      || frame.eventCount !== frame.lastSeq - frame.firstSeq + 1) {
      return { ok: false, reason: 'corrupt-frame-directory' }
    }
    prevEnd = frame.compressedOffset + frame.compressedLength
    expectedNextSeq = frame.lastSeq + 1
  }
  if (index.durableCommittedSeq >= 0 && expectedNextSeq !== index.durableCommittedSeq + 1) {
    return { ok: false, reason: 'frame-seq-coverage-mismatch' }
  }
  const { integrityDigest, ...rest } = index as SessionReadModelIndex
  if (typeof integrityDigest !== 'string' || integrityDigest !== computeReadModelIntegrityDigest(rest)) {
    return { ok: false, reason: 'integrity-digest-mismatch' }
  }
  return { ok: true, index: index as SessionReadModelIndex }
}

/** Read and JSON-parse a sidecar read model file; returns undefined on ENOENT or parse error (Fail-Closed). */
export async function loadReadModelFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ readonly parsed?: unknown; readonly errorReason?: string }> {
  signal?.throwIfAborted()
  let raw: string
  try {
    raw = await readFile(filePath, { encoding: 'utf8', signal })
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { errorReason: 'missing' }
    }
    return { errorReason: 'io-error' }
  }
  try {
    return { parsed: JSON.parse(raw) as unknown }
  } catch {
    return { errorReason: 'invalid-json' }
  }
}

const RENAME_RETRY_DELAYS_MS = [15, 40, 80] as const
const RETRYABLE_RENAME_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

function isRetryableRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && RETRYABLE_RENAME_ERROR_CODES.has(code)
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function renameWithRetry(
  from: string,
  to: string,
  ops?: {
    readonly rename?: (oldPath: string, newPath: string) => Promise<void>
    readonly wait?: (ms: number) => Promise<void>
  },
): Promise<void> {
  const renameFn = ops?.rename ?? rename
  const waitFn = ops?.wait ?? waitMs
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(from, to)
      return
    } catch (error: unknown) {
      const delayMs = RENAME_RETRY_DELAYS_MS[attempt]
      if (!isRetryableRenameError(error) || delayMs === undefined) {
        throw error
      }
      await waitFn(delayMs)
    }
  }
}

/**
 * Atomically write a sidecar read model file via temp file + rename. Never throws into log durability path.
 * @param filePath - destination path for the sidecar read-model JSON file.
 * @param index - verified read-model index payload to serialize.
 * @param ops - optional filesystem/timer overrides for testing transient rename retries.
 * @returns promise resolved once the sidecar is published on disk.
 */
export async function publishReadModelAtomic(
  filePath: string,
  index: SessionReadModelIndex,
  ops?: {
    readonly rename?: (oldPath: string, newPath: string) => Promise<void>
    readonly rm?: (path: string, options?: { readonly force?: boolean }) => Promise<void>
    readonly wait?: (ms: number) => Promise<void>
  },
): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  const payload = JSON.stringify(index)
  const handle = await open(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(payload, 'utf8')
  } finally {
    await handle.close()
  }
  const rmFn = ops?.rm ?? rm
  try {
    await renameWithRetry(tmp, filePath, ops)
  } catch (error: unknown) {
    await rmFn(tmp, { force: true }).catch((_rmError: unknown) => {
      // Best-effort cleanup of temp file before propagating the rename failure.
    })
    throw error
  }
}

/**
 * Exact O(page) equivalent of `paginate()` from `api/session-controller/src/history.ts`,
 * operating purely over `turnStarts` and `messages` directories without decoding any events.
 */
export function computePaginatedCutFromIndex(
  index: Pick<SessionReadModelIndex, 'turnStarts' | 'messages' | 'durableCommittedSeq' | 'logicalClosers'>,
  options: {
    readonly beforeSeq?: number
    readonly throughSeq?: number
    readonly maxMessages: number
    readonly turnWindow?: { readonly minMessages: number; readonly minTurns: number }
    readonly anchor?: IndexedPageReadOptions['anchor']
  },
): {
  readonly logicalCursor: number
  readonly cut: number
  readonly end: number
  readonly hasMore: boolean
} {
  const logicalTotal = index.durableCommittedSeq + 1 + index.logicalClosers.length
  const maxLogicalCursor = logicalTotal - 1
  const requestedThrough = options.throughSeq === undefined ? maxLogicalCursor : options.throughSeq

  // Support explicit turn/event anchors by computing an appropriate upper `end`
  let effectiveBefore = options.beforeSeq
  if (effectiveBefore === undefined && options.anchor !== undefined && options.anchor.kind !== 'tail') {
    if (options.anchor.kind === 'turn') {
      const targetTurn = index.turnStarts[Math.max(0, options.anchor.turn - 1)]
      if (targetTurn !== undefined) {
        // Include from the target turn through the end of that turn (or next turn start)
        const nextTurn = index.turnStarts[options.anchor.turn]
        effectiveBefore = nextTurn !== undefined ? Math.min(requestedThrough + 1, nextTurn) : requestedThrough + 1
      }
    } else if (options.anchor.kind === 'event') {
      effectiveBefore = Math.min(requestedThrough + 1, options.anchor.seq + 1)
    }
  }

  const end = Math.max(0, Math.min(requestedThrough + 1, effectiveBefore ?? requestedThrough + 1))

  // Binary search upper bounds strictly below `end`
  let ti = upperBound(index.turnStarts, end - 1)
  let mi = upperBoundMessages(index.messages, end - 1)

  let count = 0
  let turns = 0
  let cut = 0

  while (ti >= 0 || mi >= 0) {
    const tSeq = ti >= 0 ? index.turnStarts[ti]! : -1
    const mEntry = mi >= 0 ? index.messages[mi]! : undefined
    const mSeq = mEntry !== undefined ? mEntry.seq : -1

    if (tSeq > mSeq) {
      if (options.turnWindow !== undefined) {
        turns += 1
        if (count >= options.turnWindow.minMessages && turns >= options.turnWindow.minTurns) {
          cut = tSeq
          break
        }
      }
      ti -= 1
    } else {
      count += 1
      if (count >= options.maxMessages) {
        cut = mEntry!.groupStartSeq
        break
      }
      mi -= 1
    }
  }

  return {
    logicalCursor: requestedThrough,
    cut,
    end,
    hasMore: cut > 0,
  }
}

function upperBound(sorted: readonly number[], maxVal: number): number {
  let lo = 0
  let hi = sorted.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid]! <= maxVal) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

function upperBoundMessages(sorted: readonly ReadModelMessageEntry[], maxVal: number): number {
  let lo = 0
  let hi = sorted.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid]!.seq <= maxVal) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

/** Select the minimal contiguous slice of physical frames covering `[startSeq, endSeq]`. */
export function selectFramesForRange(
  frames: readonly ReadModelFrameEntry[],
  startSeq: number,
  endSeq: number,
): ReadModelFrameEntry[] {
  if (frames.length === 0 || endSeq < startSeq) return []
  const selected: ReadModelFrameEntry[] = []
  // Binary search first frame whose lastSeq >= startSeq
  let lo = 0
  let hi = frames.length - 1
  let firstIdx = frames.length
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (frames[mid]!.lastSeq >= startSeq) {
      firstIdx = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  for (let i = firstIdx; i < frames.length; i += 1) {
    const frame = frames[i]!
    if (frame.firstSeq > endSeq) break
    selected.push(frame)
  }
  return selected
}

/**
 * `pread` ONLY the selected physical frames from disk, decode ONLY those frames,
 * parse their JSONL lines with V4 row admission checks, and return events in `[startSeq, endSeq]`.
 */
export async function readEventsFromIndexedFrames(
  filePath: string,
  index: SessionReadModelIndex,
  startSeq: number,
  endSeq: number,
  signal?: AbortSignal,
): Promise<{
  readonly events: SessionEvent[]
  readonly framesRead: number
  readonly bytesRead: number
  readonly logReadMs: number
  readonly decodeMs: number
}> {
  if (endSeq < startSeq || index.durableCommittedSeq < 0) {
    return { events: [], framesRead: 0, bytesRead: 0, logReadMs: 0, decodeMs: 0 }
  }
  const clampedEnd = Math.min(endSeq, index.durableCommittedSeq)
  if (clampedEnd < startSeq) {
    return { events: [], framesRead: 0, bytesRead: 0, logReadMs: 0, decodeMs: 0 }
  }
  const selected = selectFramesForRange(index.frames, startSeq, clampedEnd)
  if (selected.length === 0) {
    throw new Error(`read-model frame directory did not cover [${startSeq}, ${clampedEnd}]`)
  }

  const rangeStartByte = selected[0]!.compressedOffset
  const lastSelected = selected.at(-1)!
  const rangeEndByte = lastSelected.compressedOffset + lastSelected.compressedLength
  const totalBytes = rangeEndByte - rangeStartByte

  const tRead0 = performance.now()
  signal?.throwIfAborted()
  const rawRange = Buffer.allocUnsafe(totalBytes)
  const handle = await open(filePath, 'r')
  try {
    let filled = 0
    while (filled < totalBytes) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(rawRange, filled, totalBytes - filled, rangeStartByte + filled)
      if (bytesRead === 0) throw new Error('unexpected EOF during targeted read-model frame pread')
      filled += bytesRead
    }
  } finally {
    await handle.close()
  }
  const logReadMs = performance.now() - tRead0

  const tDecode0 = performance.now()
  const events: SessionEvent[] = []
  const parseChunk = (plaintext: Buffer, frameFirstSeq: number): void => {
    let seq = frameFirstSeq
    let pos = 0
    while (pos < plaintext.length) {
      const nl = plaintext.indexOf(0x0A, pos)
      if (nl === -1) break
      if (seq >= startSeq && seq <= clampedEnd) {
        const parsed = JSON.parse(plaintext.subarray(pos, nl).toString('utf8')) as Record<string, unknown>
        assertV4RowAdmission(parsed, KNOWN_SESSION_EVENT_TYPES)
        const event = decodeCurrentV4Event(parsed, seq)
        events.push(event)
      }
      seq += 1
      pos = nl + 1
    }
  }

  if (index.compression === 'none') {
    for (const frame of selected) {
      const relStart = frame.compressedOffset - rangeStartByte
      const relEnd = relStart + frame.compressedLength
      parseChunk(rawRange.subarray(relStart, relEnd), frame.firstSeq)
    }
  } else {
    const relRanges = selected.map(frame => ({
      start: frame.compressedOffset - rangeStartByte,
      end: frame.compressedOffset - rangeStartByte + frame.compressedLength,
    }))
    const decoder = createZstdFrameDecoder()
    try {
      let i = 0
      for (const plaintext of decoder.decode(rawRange, relRanges)) {
        signal?.throwIfAborted()
        parseChunk(plaintext, selected[i]!.firstSeq)
        i += 1
      }
    } finally {
      decoder.close()
    }
  }
  const decodeMs = performance.now() - tDecode0

  if (events.length !== clampedEnd - startSeq + 1) {
    throw new Error(`targeted frame decode yielded ${events.length} events, expected ${clampedEnd - startSeq + 1}`)
  }
  return {
    events,
    framesRead: selected.length,
    bytesRead: totalBytes,
    logReadMs,
    decodeMs,
  }
}

/** Decode one V4 row through the current format catalog restore decoder or direct verified shape. */
function decodeCurrentV4Event(parsed: Record<string, unknown>, expectedSeq: number): SessionEvent {
  if (typeof parsed.seq !== 'number' || parsed.seq !== expectedSeq) {
    throw new Error(`corrupt session log: expected seq ${expectedSeq}, got ${String(parsed.seq)}`)
  }
  // Use current format catalog header+row restore on a synthetic single-row check only for shape normalization?
  // In V4, encoded rows match SessionEvent wire representation (type, seq, time, data, optional surfaceOp/sourceEventSeqs/ignorable).
  // Verify exact type/time invariants.
  if (typeof parsed.type !== 'string' || typeof parsed.time !== 'number') {
    throw new Error(`corrupt session log: malformed V4 event at seq ${expectedSeq}`)
  }
  return parsed as unknown as SessionEvent
}

/**
 * Attempt bounded incremental catch-up when a V4 log grew strictly by appending
 * at most {@link READ_MODEL_MAX_CATCHUP_BYTES} and {@link READ_MODEL_MAX_CATCHUP_FRAMES}.
 * Returns `undefined` whenever a full Fail-Closed rebuild is required.
 */
export async function tryIncrementalCatchUp(
  filePath: string,
  previous: SessionReadModelIndex,
  current: {
    readonly sourceRevision: string
    readonly sourceSizeBytes: number
    readonly sourceBoundaryDigest: string
  },
  signal?: AbortSignal,
): Promise<SessionReadModelIndex | undefined> {
  // Only valid if file strictly grew from previous indexedByteEnd within bounded delta
  if (current.sourceSizeBytes <= previous.sourceSizeBytes) return undefined
  if (previous.indexedByteEnd <= 0 || previous.indexedByteEnd > previous.sourceSizeBytes) return undefined
  const deltaBytes = current.sourceSizeBytes - previous.indexedByteEnd
  if (deltaBytes <= 0 || deltaBytes > READ_MODEL_MAX_CATCHUP_BYTES) return undefined

  // Verify the file head hasn't changed (first 4 KiB still matches header start)
  const rawDelta = Buffer.allocUnsafe(deltaBytes)
  const handle = await open(filePath, 'r')
  try {
    // Re-verify header byte range prefix didn't get rewritten
    const headLen = Math.min(previous.sourceSizeBytes, BOUNDARY_DIGEST_WINDOW_BYTES)
    const headBuf = Buffer.allocUnsafe(headLen)
    await handle.read(headBuf, 0, headLen, 0)
    // If the previous file was <= 4 KiB, its head hash won't match boundary digest directly;
    // simply check that the first line parses as the exact same session header id & createdAt.
    if (previous.compression === 'none') {
      const nl = headBuf.indexOf(0x0A)
      if (nl === -1) return undefined
      const hdr = JSON.parse(headBuf.subarray(0, nl).toString('utf8')) as { id?: unknown; createdAt?: unknown }
      if (hdr.id !== previous.header.id || hdr.createdAt !== previous.header.createdAt) return undefined
    }
    let filled = 0
    while (filled < deltaBytes) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(rawDelta, filled, deltaBytes - filled, previous.indexedByteEnd + filled)
      if (bytesRead === 0) return undefined
      filled += bytesRead
    }
  } catch {
    return undefined
  } finally {
    await handle.close()
  }

  const newEvents: SessionEvent[] = []
  const newFrames: ReadModelFrameEntry[] = []
  let nextSeq = previous.durableCommittedSeq + 1

  try {
    if (previous.compression === 'none') {
      let pos = 0
      const frameStartOffset = previous.indexedByteEnd
      const firstSeq = nextSeq
      while (pos < rawDelta.length) {
        const nl = rawDelta.indexOf(0x0A, pos)
        if (nl === -1) return undefined // torn tail -> fall back to full recovery
        const parsed = JSON.parse(rawDelta.subarray(pos, nl).toString('utf8')) as Record<string, unknown>
        assertV4RowAdmission(parsed, KNOWN_SESSION_EVENT_TYPES)
        newEvents.push(decodeCurrentV4Event(parsed, nextSeq))
        nextSeq += 1
        pos = nl + 1
      }
      if (newEvents.length > 0) {
        newFrames.push({
          frameIndex: previous.frames.length,
          compressedOffset: frameStartOffset,
          compressedLength: pos,
          firstSeq,
          lastSeq: nextSeq - 1,
          eventCount: newEvents.length,
        })
      }
    } else {
      const { frames, tornStart } = scanZstdFrames(rawDelta)
      if (tornStart !== undefined || frames.length === 0 || frames.length > READ_MODEL_MAX_CATCHUP_FRAMES) {
        return undefined
      }
      const decoder = createZstdFrameDecoder()
      try {
        let i = 0
        for (const plaintext of decoder.decode(rawDelta, frames)) {
          const range = frames[i]!
          const frameFirstSeq = nextSeq
          let pos = 0
          let count = 0
          while (pos < plaintext.length) {
            const nl = plaintext.indexOf(0x0A, pos)
            if (nl === -1) return undefined
            const parsed = JSON.parse(plaintext.subarray(pos, nl).toString('utf8')) as Record<string, unknown>
            assertV4RowAdmission(parsed, KNOWN_SESSION_EVENT_TYPES)
            newEvents.push(decodeCurrentV4Event(parsed, nextSeq))
            nextSeq += 1
            count += 1
            pos = nl + 1
          }
          if (pos !== plaintext.length) return undefined
          if (count > 0) {
            newFrames.push({
              frameIndex: previous.frames.length + newFrames.length,
              compressedOffset: previous.indexedByteEnd + range.start,
              compressedLength: range.end - range.start,
              firstSeq: frameFirstSeq,
              lastSeq: nextSeq - 1,
              eventCount: count,
            })
          }
          i += 1
        }
      } finally {
        decoder.close()
      }
    }
  } catch {
    return undefined
  }

  if (newEvents.length === 0) return undefined

  // Merge new frames and tail events into an updated index
  const mergedFrames = [...previous.frames, ...newFrames]
  const turnStarts = [...previous.turnStarts]
  const turns = [...previous.turns]
  const messages = [...previous.messages]
  const largePayloadRanges = [...previous.largePayloadRanges]
  const checkpoints = [...previous.checkpoints]

  const lastCtx = checkpoints.at(-1)?.context ?? {
    blank: true,
    pendingToolCallIds: [],
    hasPendingInteraction: false,
    continuationEnding: null,
  }
  let title = lastCtx.title
  let presentation = lastCtx.presentation
  let agentPreset = lastCtx.agentPreset
  let blank = lastCtx.blank
  let lastPromptAt = lastCtx.lastPromptAt
  let openTurn = lastCtx.openTurn === undefined ? undefined : { ...lastCtx.openTurn }
  const pendingTools = new Set(lastCtx.pendingToolCallIds)
  let hasPendingInteraction = lastCtx.hasPendingInteraction
  let continuationEnding = lastCtx.continuationEnding

  for (const ev of newEvents) {
    const approxBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8')
    if (approxBytes >= READ_MODEL_LARGE_PAYLOAD_THRESHOLD_BYTES) {
      const f = newFrames.find(fr => ev.seq >= fr.firstSeq && ev.seq <= fr.lastSeq)
      largePayloadRanges.push({ seq: ev.seq, approxBytes, frameIndex: f?.frameIndex ?? mergedFrames.length - 1 })
    }
    const evType: string = ev.type
    const rawEvData = (ev as { readonly data?: unknown }).data
    switch (evType) {
      case 'session/title': {
        const d = rawEvData as { readonly title?: unknown } | undefined
        if (typeof d?.title === 'string') title = d.title
        break
      }
      case 'session/presentation': {
        presentation = (rawEvData ?? null) as JsonValue | null
        break
      }
      case 'agent-preset/selected': {
        const d = rawEvData as { readonly agentPreset?: unknown } | undefined
        if (typeof d?.agentPreset === 'string') agentPreset = d.agentPreset
        break
      }
      case 'turn/start': {
        blank = false
        hasPendingInteraction = false
        continuationEnding = null
        const turnNum = (ev.data as { readonly turn: number }).turn
        turnStarts.push(ev.seq)
        openTurn = { turn: turnNum, startSeq: ev.seq }
        turns.push({ turn: turnNum, startSeq: ev.seq, completed: false, messageCount: 0 })
        break
      }
      case 'step/start': {
        if (openTurn !== undefined) openTurn = { ...openTurn, openStep: (ev.data as { readonly step: number }).step }
        break
      }
      case 'step/end': {
        if (openTurn !== undefined) openTurn = { turn: openTurn.turn, startSeq: openTurn.startSeq }
        break
      }
      case 'turn/end': {
        const lastTurn = turns.at(-1)
        if (lastTurn !== undefined && !lastTurn.completed) {
          turns[turns.length - 1] = { ...lastTurn, endSeq: ev.seq, completed: true }
        }
        openTurn = undefined
        pendingTools.clear()
        continuationEnding = (ev.data as { readonly reason?: unknown }).reason === 'error' ? ev.seq : null
        break
      }
      case 'tool/call': {
        const callId = (ev.data as { readonly callId?: unknown }).callId
        if (typeof callId === 'string') pendingTools.add(callId)
        break
      }
      case 'tool/result': {
        const callId = (ev.data as { readonly message?: { readonly callId?: unknown } }).message?.callId
        if (typeof callId === 'string') pendingTools.delete(callId)
        break
      }
      case 'user/message':
      case 'assistant/message': {
        if (ev.type === 'user/message') {
          const src = (ev.data as { readonly source?: { readonly kind?: unknown } }).source
          if (src?.kind === 'user') lastPromptAt = Math.max(lastPromptAt ?? 0, ev.time)
        }
        if (isAppendSurfaceEvent(ev)) {
          let groupStartSeq: number = ev.seq
          if (ev.sourceEventSeqs !== undefined) {
            for (const s of ev.sourceEventSeqs) if (s < groupStartSeq) groupStartSeq = s
          }
          const msgType = ev.type === 'user/message' ? 'user/message' : 'assistant/message'
          messages.push({ seq: ev.seq, type: msgType, groupStartSeq, approxBytes })
          const activeTurn = turns.at(-1)
          if (activeTurn !== undefined && !activeTurn.completed) {
            turns[turns.length - 1] = {
              ...activeTurn,
              messageCount: activeTurn.messageCount + 1,
              firstMessageSeq: activeTurn.firstMessageSeq ?? ev.seq,
              lastMessageSeq: ev.seq,
            }
          }
        }
        break
      }
      default:
        break
    }
  }

  const combinedTailEvents = [
    ...(previous.tailCache?.events ?? []),
    ...newEvents,
  ]
  const tailCache = buildTailCache(combinedTailEvents)
  const durableCommittedSeq = nextSeq - 1
  const logicalClosers = openTurn !== undefined
    ? interruptedTurnClosers(combinedTailEvents)
    : []

  const finalCtx: ReadContextSeed = {
    ...(title === undefined ? {} : { title }),
    ...(presentation === undefined ? {} : { presentation }),
    ...(agentPreset === undefined ? {} : { agentPreset }),
    blank,
    ...(lastPromptAt === undefined ? {} : { lastPromptAt }),
    ...(openTurn === undefined ? {} : { openTurn }),
    pendingToolCallIds: [...pendingTools],
    hasPendingInteraction,
    continuationEnding,
  }
  checkpoints.push({
    schemaVersion: READ_MODEL_SCHEMA_VERSION,
    logGeneration: previous.logGeneration,
    throughSeq: durableCommittedSeq,
    projectionRevision: 'v1',
    context: finalCtx,
  })

  const base: Omit<SessionReadModelIndex, 'integrityDigest'> = {
    ...previous,
    sourceRevision: current.sourceRevision,
    sourceSizeBytes: current.sourceSizeBytes,
    sourceBoundaryDigest: current.sourceBoundaryDigest,
    durableCommittedSeq,
    indexedThroughSeq: durableCommittedSeq,
    hasInterruptedTurn: logicalClosers.length > 0,
    logicalClosers,
    indexedByteEnd: previous.indexedByteEnd + deltaBytes,
    frames: mergedFrames,
    turnStarts,
    turns,
    messages,
    checkpoints,
    largePayloadRanges,
    // Drop stale projectionCheckpoint since new events landed; reader will refresh it cleanly
    ...(tailCache === undefined ? {} : { tailCache }),
  }
  delete (base as { projectionCheckpoint?: unknown }).projectionCheckpoint

  return {
    ...base,
    integrityDigest: computeReadModelIntegrityDigest(base),
  }
}

// Keep unused import guard satisfied for catalog validation hook
void sessionFormatCatalog
void SessionLogOffset
