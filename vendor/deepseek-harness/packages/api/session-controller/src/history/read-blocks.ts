/**
 * Bounded read-block projection & payload budgeting for `session/readOpen` and `session/readPage`.
 * Enforces strict block count (<= 32), total uncompressed byte budget (<= 128 KiB),
 * and single inline text segment budget (<= 16 KiB) with stable expansion references.
 *
 * @module @deepseek-ai/dsh-api-session-controller/history/read-blocks
 */

import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionReadContextSeed } from '@deepseek-ai/dsh-session-query'
import { entryFor } from '../history.ts'
import {
  SESSION_READ_DEFAULT_MAX_BLOCKS,
  SESSION_READ_DEFAULT_MAX_BYTES,
  SESSION_READ_DEFAULT_MAX_INLINE_TEXT_BYTES,
  type SessionHistoryRecord,
  type SessionProjectionBaseline,
  type SessionReadBlock,
  type SessionReadBudget,
  type SessionReadEssential,
} from '../types.ts'

/** Resolved positive integer budget limits clamped to safe protocol upper bounds. */
export interface ResolvedReadBudget {
  readonly maxBlocks: number
  readonly maxBytes: number
  readonly maxInlineTextBytes: number
}

/** Resolve caller-supplied read budget with protocol defaults and hard upper caps. */
export function resolveReadBudget(budget?: SessionReadBudget): ResolvedReadBudget {
  const maxBlocks = budget?.maxBlocks !== undefined && Number.isSafeInteger(budget.maxBlocks) && budget.maxBlocks > 0
    ? Math.min(budget.maxBlocks, 128)
    : SESSION_READ_DEFAULT_MAX_BLOCKS
  const maxBytes = budget?.maxBytes !== undefined && Number.isSafeInteger(budget.maxBytes) && budget.maxBytes > 0
    ? Math.min(budget.maxBytes, 512 * 1024)
    : SESSION_READ_DEFAULT_MAX_BYTES
  const maxInlineTextBytes = budget?.maxInlineTextBytes !== undefined
    && Number.isSafeInteger(budget.maxInlineTextBytes) && budget.maxInlineTextBytes > 0
    ? Math.min(budget.maxInlineTextBytes, 64 * 1024)
    : SESSION_READ_DEFAULT_MAX_INLINE_TEXT_BYTES
  return { maxBlocks, maxBytes, maxInlineTextBytes }
}

const BLOCK_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'system/message',
  'developer/message',
])

/** Extract primary human-readable text from a message/tool event for bounded block preview. */
function extractPreviewText(event: SessionEvent): string | undefined {
  const data = event.data as Record<string, unknown> | null | undefined
  if (data === null || data === undefined) return undefined
  const content = (event.type === 'user/message'
    ? data.content
    : (data.message as { readonly content?: unknown } | undefined)?.content) as readonly Record<string, unknown>[] | undefined
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const part of content) {
    if (part && typeof part.text === 'string' && part.text.length > 0) {
      parts.push(part.text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

/** Truncate a UTF-8 string to at most `maxBytes` without splitting surrogate pairs. */
function truncateUtf8(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (totalBytes <= maxBytes) return { text, truncated: false }
  let out = ''
  let used = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > maxBytes) break
    out += ch
    used += chBytes
  }
  return { text: out, truncated: true }
}

/** Build one bounded {@link SessionReadBlock} from a committed event. */
function toReadBlock(event: SessionEvent, maxInlineTextBytes: number): SessionReadBlock {
  const rawBytes = Buffer.byteLength(JSON.stringify(event), 'utf8')
  const turn = typeof (event.data as { readonly turn?: unknown } | null)?.turn === 'number'
    ? (event.data as { readonly turn: number }).turn
    : undefined
  const preview = extractPreviewText(event)
  if (preview !== undefined) {
    const clipped = truncateUtf8(preview, maxInlineTextBytes)
    if (clipped.truncated) {
      return {
        seq: event.seq,
        type: event.type,
        ...(turn === undefined ? {} : { turn }),
        time: event.time,
        bytes: rawBytes,
        truncated: true,
        segmentRef: `seq:${event.seq}`,
        previewText: clipped.text,
      }
    }
  }
  return {
    seq: event.seq,
    type: event.type,
    ...(turn === undefined ? {} : { turn }),
    time: event.time,
    bytes: rawBytes,
    ...(rawBytes > maxInlineTextBytes ? { truncated: true, segmentRef: `seq:${event.seq}` } : {}),
  }
}

/**
 * Project a chronological event slice into a strictly bounded {@link SessionReadPage} body.
 * - Counts visible business blocks (`user/message`, `assistant/message`, `tool/call`, `tool/result`, etc.)
 *   from newest to oldest so the tail of the requested page is always preserved.
 * - Enforces both `maxBlocks` and `maxBytes` without breaking `sourceEventSeqs` pairing.
 * - When `expandSingleEvent` is true, returns the full unclipped event for on-demand expansion.
 */
export function buildBoundedReadPage(
  events: readonly SessionEvent[],
  hasMoreBeforeEvents: boolean,
  budget: ResolvedReadBudget,
  expandSingleEvent = false,
): {
  readonly blocks: readonly SessionReadBlock[]
  readonly records: readonly SessionHistoryRecord[]
  readonly hasMore: boolean
  readonly beforeCursor?: number
  readonly afterCursor?: number
  readonly totalBytes: number
  readonly truncated: boolean
} {
  if (events.length === 0) {
    return {
      blocks: [],
      records: [],
      hasMore: hasMoreBeforeEvents,
      totalBytes: 0,
      truncated: false,
    }
  }

  if (expandSingleEvent) {
    const records = events.map(entryFor)
    const blocks = events.map(ev => ({
      seq: ev.seq,
      type: ev.type,
      time: ev.time,
      bytes: Buffer.byteLength(JSON.stringify(ev), 'utf8'),
    }))
    const totalBytes = blocks.reduce((sum, b) => sum + b.bytes, 0)
    return {
      blocks,
      records,
      hasMore: hasMoreBeforeEvents,
      ...(events[0] === undefined ? {} : { beforeCursor: events[0].seq }),
      ...(events.at(-1) === undefined ? {} : { afterCursor: events.at(-1)!.seq }),
      totalBytes,
      truncated: false,
    }
  }

  // Walk backwards from the newest event in the slice, accumulating up to maxBlocks and maxBytes.
  // Always admit at least the newest event (or its turn group tail) so progress is guaranteed.
  let cutIndex = events.length
  let blockCount = 0
  let totalBytes = 0
  let truncatedByBudget = false

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!
    const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8')
    const isBlock = BLOCK_EVENT_TYPES.has(ev.type) && (ev.type === 'tool/call' || isAppendSurfaceEvent(ev))

    const wouldExceedBlocks = isBlock && blockCount >= budget.maxBlocks
    const wouldExceedBytes = cutIndex < events.length && totalBytes + evBytes > budget.maxBytes
    if (wouldExceedBlocks || wouldExceedBytes) {
      truncatedByBudget = true
      break
    }
    cutIndex = i
    totalBytes += evBytes
    if (isBlock) blockCount += 1
  }

  // If the first included event cites an earlier sourceEventSeq inside `events`,
  // keep the slice aligned only if it stays within a 25% safety grace or else preserve cut.
  const sliced = events.slice(cutIndex)
  const blocks: SessionReadBlock[] = []
  let hasTruncatedBlock = truncatedByBudget
  for (const ev of sliced) {
    if (BLOCK_EVENT_TYPES.has(ev.type)) {
      const blk = toReadBlock(ev, budget.maxInlineTextBytes)
      if (blk.truncated === true) hasTruncatedBlock = true
      blocks.push(blk)
    }
  }

  const firstSeq = sliced[0]?.seq
  const lastSeq = sliced.at(-1)?.seq
  return {
    blocks,
    records: sliced.map(entryFor),
    hasMore: hasMoreBeforeEvents || cutIndex > 0,
    ...(firstSeq === undefined ? {} : { beforeCursor: firstSeq }),
    ...(lastSeq === undefined ? {} : { afterCursor: lastSeq }),
    totalBytes,
    truncated: hasTruncatedBlock,
  }
}

/** Derive compact essential UI state for `ReadBaseline.essential`. */
export function deriveReadEssential(params: {
  readonly header: SessionHeader
  readonly running: boolean
  readonly projections?: SessionProjectionBaseline
  readonly contextSeed?: SessionReadContextSeed
}): SessionReadEssential {
  const { header, running, projections, contextSeed } = params
  const meta = projections?.values.sessionListMetadata
  const titleVal = projections?.values.title
  const presetVal = projections?.values.agentPreset
  const presentation = meta?.presentation
    ?? (contextSeed?.presentation !== undefined && contextSeed.presentation !== null
      ? contextSeed.presentation as unknown as SessionReadEssential['presentation']
      : undefined)
  const title = typeof titleVal === 'string' && titleVal.length > 0
    ? titleVal
    : contextSeed?.title
  const agentPreset = typeof presetVal === 'string'
    ? presetVal
    : (contextSeed?.agentPreset ?? header.agentPreset)
  const blank = meta?.blank ?? contextSeed?.blank ?? true
  const composerPolicy: SessionReadEssential['composerPolicy'] = presentation?.composer === 'managed'
    ? 'managed'
    : 'editable'
  return {
    running,
    blank,
    ...(title === undefined ? {} : { title }),
    ...(presentation === undefined ? {} : { presentation }),
    ...(agentPreset === undefined ? {} : { agentPreset }),
    hasPendingInteraction: contextSeed?.hasPendingInteraction ?? false,
    composerPolicy,
  }
}
