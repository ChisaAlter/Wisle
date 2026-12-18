/**
 * Pure-data document text extraction, full-transcript search (Ctrl+F), and
 * full-document plain-text collection (Ctrl+A / Ctrl+C) for virtualized transcripts.
 *
 * Operates directly over ConversationDocument/ChatSnapshot data structures so
 * unmounted history blocks and collapsed process groups are searchable and
 * selectable without mounting DOM nodes.
 */
import type {
  ConversationGroupData, ConversationGroupedView, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatConversationViewNode, ChatNode } from '../contract/chat-nodes.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import { chatRenderKey } from './render-entry.ts'

/** Maximum number of matches returned for a single query to keep UI responsive. */
export const MAX_DOCUMENT_SEARCH_MATCHES = 5000

/** Indexed plain-text representation of one top-level RenderEntry. */
export interface IndexedDocumentEntry {
  readonly entryIndex: number
  readonly entryKey: string
  readonly flowKey: string
  readonly turn: number | undefined
  readonly groupKey: string | undefined
  readonly text: string
  readonly estimatedHeight: number
}

/** One case-insensitive substring hit inside the ConversationDocument. */
export interface DocumentSearchMatch {
  readonly matchIndex: number
  readonly entryIndex: number
  readonly entryKey: string
  readonly flowKey: string
  readonly turn: number | undefined
  readonly groupKey: string | undefined
  readonly startOffset: number
  readonly endOffset: number
  readonly query: string
}

/** Result of searching the entire ConversationDocument text index. */
export interface DocumentSearchResult {
  readonly query: string
  readonly matches: readonly DocumentSearchMatch[]
  readonly truncated: boolean
}

const nodeTextCache = new WeakMap<ChatConversationViewNode, string>()
const nodePartTextCache = new WeakMap<ChatConversationViewNode, Map<string, string>>()

function turnOf(node: ChatConversationViewNode | undefined): number | undefined {
  const loc = node?.location
  return loc?.kind === 'turn' || loc?.kind === 'step' ? loc.turn.turn : undefined
}

function pushText(parts: string[], value: unknown): void {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (trimmed.length > 0) parts.push(trimmed)
}

function extractContentBlocksText(blocks: unknown, parts: string[]): void {
  if (!Array.isArray(blocks)) return
  for (const block of blocks) {
    if (typeof block === 'string') {
      pushText(parts, block)
      continue
    }
    if (block === null || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    if (typeof rec.text === 'string') pushText(parts, rec.text)
    if (typeof rec.reasoning === 'string') pushText(parts, rec.reasoning)
    if (typeof rec.thinking === 'string') pushText(parts, rec.thinking)
    if (typeof rec.content === 'string') pushText(parts, rec.content)
    else if (Array.isArray(rec.content)) extractContentBlocksText(rec.content, parts)
    if (typeof rec.name === 'string' && (rec.type === 'tool_use' || rec.kind === 'tool-call' || rec.kind === 'tool-result')) {
      pushText(parts, rec.name)
    }
    if (rec.input !== undefined && typeof rec.input === 'string') pushText(parts, rec.input)
    if (rec.output !== undefined && typeof rec.output === 'string') pushText(parts, rec.output)
    if (rec.result !== undefined && typeof rec.result === 'string') pushText(parts, rec.result)
    if (rec.error !== undefined && typeof rec.error === 'string') pushText(parts, rec.error)
  }
}

function extractToolBlockText(block: unknown, parts: string[], depth = 0): void {
  if (block === null || typeof block !== 'object' || depth > 5) return
  const rec = block as Record<string, unknown>
  if (typeof rec.name === 'string') pushText(parts, rec.name)
  if (typeof rec.toolName === 'string') pushText(parts, rec.toolName)
  if (typeof rec.summary === 'string') pushText(parts, rec.summary)
  if (typeof rec.args === 'string') pushText(parts, rec.args)
  else if (rec.args !== null && typeof rec.args === 'object') {
    const args = rec.args as Record<string, unknown>
    for (const key of ['path', 'file_path', 'filePath', 'command', 'cmd', 'query', 'pattern', 'url', 'prompt', 'title']) {
      if (typeof args[key] === 'string') pushText(parts, args[key])
    }
  }
  if (typeof rec.result === 'string') pushText(parts, rec.result)
  else if (rec.result !== null && typeof rec.result === 'object') {
    const res = rec.result as Record<string, unknown>
    if (typeof res.output === 'string') pushText(parts, res.output)
    if (typeof res.stdout === 'string') pushText(parts, res.stdout)
    if (typeof res.stderr === 'string') pushText(parts, res.stderr)
    if (typeof res.text === 'string') pushText(parts, res.text)
    if (typeof res.error === 'string') pushText(parts, res.error)
    if (Array.isArray(res.content)) extractContentBlocksText(res.content, parts)
  }
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) extractToolBlockText(child, parts, depth + 1)
  }
}

function extractNodeTextUncached(node: ChatConversationViewNode, groupPart?: string): string {
  const rawData: unknown = node.data
  if (typeof rawData === 'string') return rawData.trim()
  if (rawData === undefined || rawData === null || typeof rawData !== 'object') {
    return ''
  }
  const data = rawData as Record<string, unknown>
  const parts: string[] = []
  const kind = (node as ChatNode).kind as string

  if (kind === 'user' || kind === 'steering') {
    if (typeof data.text === 'string') pushText(parts, data.text)
    if (Array.isArray(data.content)) extractContentBlocksText(data.content, parts)
    return parts.join('\n')
  }

  if (kind === 'assistant-step') {
    const blocks = data.blocks
    if (Array.isArray(blocks)) {
      for (const block of blocks) {
        if (block === null || typeof block !== 'object') continue
        const rec = block as Record<string, unknown>
        const type = rec.type
        if (groupPart === 'reasoning') {
          if (type === 'reasoning' || type === 'thinking') {
            pushText(parts, rec.text ?? rec.reasoning ?? rec.thinking)
          }
          continue
        }
        if (groupPart === 'response') {
          if (type === 'reasoning' || type === 'thinking') continue
          if (typeof rec.text === 'string') pushText(parts, rec.text)
          continue
        }
        if (typeof rec.text === 'string') pushText(parts, rec.text)
        if (typeof rec.reasoning === 'string') pushText(parts, rec.reasoning)
        if (typeof rec.thinking === 'string') pushText(parts, rec.thinking)
      }
    }
    return parts.join('\n')
  }

  if (kind === 'tool' || kind === 'tool-call') {
    extractToolBlockText(data.root ?? data, parts)
    return parts.join('\n')
  }

  if (kind === 'command') {
    pushText(parts, data.name)
    pushText(parts, data.rawInput ?? data.input)
    pushText(parts, data.output ?? data.result ?? data.message)
    return parts.join('\n')
  }

  if (kind === 'manual-compaction') {
    const cmd = data.command as Record<string, unknown> | undefined
    const comp = data.compaction as Record<string, unknown> | undefined
    if (cmd) {
      pushText(parts, cmd.name)
      pushText(parts, cmd.output ?? cmd.message)
    }
    if (comp) pushText(parts, comp.summary ?? comp.text)
    return parts.join('\n')
  }

  if (kind === 'turn-process' || kind === 'turn-tail') {
    return ''
  }

  // Generic fallback for system-prompt, context-injection, compaction, error, retry, trigger, custom plugins.
  for (const field of ['text', 'message', 'summary', 'title', 'label', 'reason', 'error', 'content']) {
    const val = data[field]
    if (typeof val === 'string') pushText(parts, val)
    else if (Array.isArray(val)) extractContentBlocksText(val, parts)
    else if (val !== null && typeof val === 'object' && 'message' in val) {
      pushText(parts, (val as { message?: unknown }).message)
    }
  }
  return parts.join('\n')
}

/**
 * Extract searchable & copyable plain text from one ChatConversationViewNode.
 * Memoized in WeakMaps keyed by immutable node object identity.
 */
export function extractNodePlainText(node: ChatConversationViewNode | undefined, groupPart?: string): string {
  if (node === undefined) return ''
  if (groupPart === undefined) {
    const cached = nodeTextCache.get(node)
    if (cached !== undefined) return cached
    const text = extractNodeTextUncached(node)
    nodeTextCache.set(node, text)
    return text
  }
  let byPart = nodePartTextCache.get(node)
  if (byPart === undefined) {
    byPart = new Map()
    nodePartTextCache.set(node, byPart)
  }
  const cached = byPart.get(groupPart)
  if (cached !== undefined) return cached
  const text = extractNodeTextUncached(node, groupPart)
  byPart.set(groupPart, text)
  return text
}

/** Estimate initial CSS pixel height for an unmeasured entry from pure data (0 DOM reads). */
export function estimateEntryHeight(
  entry: RenderEntry,
  nodeStore: ChatNodeStore,
  groupedView?: ConversationGroupedView<ConversationGroupData<'chat'>>,
): number {
  if (entry.kind === 'group') {
    const group = groupedView?.groupSource(entry.key)?.getSnapshot()
    const memberCount = group?.members.length ?? 1
    // Collapsed process groups are compact (~48px incl. margins); open groups scale mildly.
    return group?.data.closed === false ? Math.min(360, 64 + memberCount * 36) : 48
  }
  const node = nodeStore.get(entry.key)
  if (node === undefined || node.visibility === 'hidden') return 0
  const kind = (node as ChatNode).kind as string
  if (kind === 'turn-process') return 36
  if (kind === 'turn-tail') return 44
  const text = extractNodePlainText(node, entry.groupPart)
  if (text.length === 0) return kind === 'tool' ? 56 : 56
  // Approximate line count at ~64 chars per line + vertical bubble/markdown padding.
  const newlineCount = text.split('\n').length - 1
  const estimatedLines = Math.max(1, Math.ceil(text.length / 64) + Math.floor(newlineCount * 0.65))
  const chrome = kind === 'assistant-step' ? 60 : 52
  return Math.min(1400, chrome + estimatedLines * 24)
}

/**
 * Build the pure-data text index for every entry in the current transcript,
 * including unmounted history blocks and collapsed process group members.
 */
export function buildDocumentTextIndex(
  entries: readonly RenderEntry[],
  nodeStore: ChatNodeStore,
  groupedView?: ConversationGroupedView<ConversationGroupData<'chat'>>,
): IndexedDocumentEntry[] {
  const indexed: IndexedDocumentEntry[] = new Array(entries.length)
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const entryKey = chatRenderKey(entry)
    if (entry.kind === 'group') {
      const group = groupedView?.groupSource(entry.key)?.getSnapshot()
      const parts: string[] = []
      let turn: number | undefined = group?.data.turn
      if (group !== undefined) {
        for (const member of group.members) {
          const memberNode = nodeStore.get(member.key)
          if (turn === undefined) turn = turnOf(memberNode)
          const text = extractNodePlainText(memberNode, member.groupPart)
          if (text.length > 0) parts.push(text)
        }
      }
      indexed[i] = {
        entryIndex: i,
        entryKey,
        flowKey: entry.key,
        turn,
        groupKey: entry.key,
        text: parts.join('\n'),
        estimatedHeight: estimateEntryHeight(entry, nodeStore, groupedView),
      }
    } else {
      const node = nodeStore.get(entry.key)
      const flowKey = entry.groupPart === undefined || entry.groupPart === 'response'
        ? entry.key
        : JSON.stringify([entry.key, entry.groupPart])
      const text = extractNodePlainText(node, entry.groupPart)
      indexed[i] = {
        entryIndex: i,
        entryKey,
        flowKey,
        turn: turnOf(node),
        groupKey: undefined,
        text,
        estimatedHeight: estimateEntryHeight(entry, nodeStore, groupedView),
      }
    }
  }
  return indexed
}

/**
 * Perform case-insensitive document-wide substring search over all indexed entries,
 * covering both mounted and unmounted blocks.
 */
export function searchDocumentIndex(
  index: readonly IndexedDocumentEntry[],
  rawQuery: string,
  maxMatches: number = MAX_DOCUMENT_SEARCH_MATCHES,
): DocumentSearchResult {
  const query = rawQuery
  if (query.length === 0) {
    return { query, matches: [], truncated: false }
  }
  const needle = query.toLowerCase()
  const needleLen = needle.length
  const matches: DocumentSearchMatch[] = []
  let truncated = false

  for (let i = 0; i < index.length; i++) {
    const item = index[i]!
    if (item.text.length < needleLen) continue
    const haystack = item.text.toLowerCase()
    let pos = haystack.indexOf(needle, 0)
    while (pos !== -1) {
      if (matches.length >= maxMatches) {
        truncated = true
        break
      }
      matches.push({
        matchIndex: matches.length,
        entryIndex: item.entryIndex,
        entryKey: item.entryKey,
        flowKey: item.flowKey,
        turn: item.turn,
        groupKey: item.groupKey,
        startOffset: pos,
        endOffset: pos + needleLen,
        query,
      })
      pos = haystack.indexOf(needle, pos + Math.max(1, needleLen))
    }
    if (truncated) break
  }

  return { query, matches, truncated }
}

/**
 * Assemble the complete plain text across the entire ConversationDocument (for Ctrl+A -> Ctrl+C),
 * including unmounted history blocks.
 */
export function collectDocumentPlainText(index: readonly IndexedDocumentEntry[]): string {
  const chunks: string[] = []
  for (let i = 0; i < index.length; i++) {
    const text = index[i]!.text
    if (text.length > 0) chunks.push(text)
  }
  return chunks.join('\n\n')
}
