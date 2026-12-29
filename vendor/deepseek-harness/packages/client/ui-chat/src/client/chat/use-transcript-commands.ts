/**
 * Document-level Ctrl+F / Cmd+F search and Ctrl+A / Cmd+A logical select-all
 * & full-document copy controller for virtualized TranscriptViewport.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type {
  ConversationGroupData, ConversationGroupedView, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import {
  buildDocumentTextIndex, collectDocumentPlainText, searchDocumentIndex,
  type DocumentSearchMatch, type IndexedDocumentEntry,
} from './document-text-index.ts'
import type { TranscriptVirtualizerHandle } from './use-transcript-virtualizer.ts'
import type { ChatViewport } from './use-chat-viewport.ts'

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [data-composer-input], [data-chat-find-input]'
const FIND_HIGHLIGHT_NAME = 'dsh-chat-find-active'
const COPIED_FEEDBACK_MS = 1600

interface TranscriptDocHandlers {
  onKeyDown: (event: KeyboardEvent) => void
  onCopy: (event: ClipboardEvent) => void
  onPointerDown: (event: PointerEvent) => void
}

const docListenerRegistries = new WeakMap<Document, Set<RefObject<TranscriptDocHandlers | null>>>()

function ensureDocumentTranscriptListeners(doc: Document): Set<RefObject<TranscriptDocHandlers | null>> {
  let set = docListenerRegistries.get(doc)
  if (set === undefined) {
    const registry = new Set<RefObject<TranscriptDocHandlers | null>>()
    docListenerRegistries.set(doc, registry)
    doc.addEventListener('keydown', (event: KeyboardEvent) => {
      for (const ref of registry) ref.current?.onKeyDown(event)
    }, true)
    doc.addEventListener('copy', (event: ClipboardEvent) => {
      for (const ref of registry) ref.current?.onCopy(event)
    }, true)
    doc.addEventListener('pointerdown', (event: PointerEvent) => {
      for (const ref of registry) ref.current?.onPointerDown(event)
    }, true)
    set = registry
  }
  return set
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(EDITABLE_SELECTOR) !== null
}

function writeClipboardText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    return navigator.clipboard.writeText(text).then(() => true, () => false)
  }
  return Promise.resolve(false)
}

function clearCssFindHighlight(): void {
  const highlights = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights
  if (highlights !== undefined) {
    highlights.delete(FIND_HIGHLIGHT_NAME)
  }
}

function applyMatchDomHighlight(
  column: HTMLElement | null,
  match: DocumentSearchMatch | null,
): void {
  clearCssFindHighlight()
  if (column === null) return
  for (const prev of column.querySelectorAll<HTMLElement>('[data-chat-find-active-match]')) {
    prev.removeAttribute('data-chat-find-active-match')
  }
  if (match === null) return
  let targetRow: HTMLElement | null = null
  for (const row of column.querySelectorAll<HTMLElement>('[data-chat-flow-key]')) {
    if (row.dataset.chatFlowKey === match.flowKey) {
      targetRow = row
      break
    }
  }
  if (targetRow === null) return
  targetRow.setAttribute('data-chat-find-active-match', 'true')
  // Expand any hidden="until-found" searchable disclosure ancestor if present.
  const needle = match.query.toLowerCase()
  if (needle.length === 0) return
  const walker = column.ownerDocument.createTreeWalker(targetRow, NodeFilter.SHOW_TEXT)
  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const textNode = current as Text
    const value = textNode.nodeValue
    if (value === null || value.length === 0) continue
    const idx = value.toLowerCase().indexOf(needle)
    if (idx < 0) continue
    for (let el: HTMLElement | null = textNode.parentElement; el !== null && el !== targetRow; el = el.parentElement) {
      if (el.getAttribute('hidden') === 'until-found') {
        el.dispatchEvent(new Event('beforematch'))
      }
    }
    // Use CSS Custom Highlight API when available (non-mutating, React-safe).
    const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
    const highlights = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights
    if (HighlightCtor !== undefined && highlights !== undefined) {
      try {
        const range = column.ownerDocument.createRange()
        range.setStart(textNode, idx)
        range.setEnd(textNode, idx + match.query.length)
        highlights.set(FIND_HIGHLIGHT_NAME, new HighlightCtor(range))
      } catch {
        // Ignore invalid range in synthetic environments.
      }
    }
    if (typeof textNode.parentElement?.scrollIntoView === 'function') {
      textNode.parentElement.scrollIntoView({ block: 'center' })
    }
    return
  }
}

export interface UseTranscriptCommandsOptions {
  readonly sessionId: string
  readonly enabled?: boolean
  readonly entries: readonly RenderEntry[]
  readonly nodeStore: ChatNodeStore
  readonly groupedView: ConversationGroupedView<ConversationGroupData<'chat'>> | undefined
  readonly frameRef: React.RefObject<HTMLDivElement | null>
  readonly viewport: ChatViewport
  readonly virtualizer: TranscriptVirtualizerHandle
  /** Runs before the view moves to a match, so a reader following the tail leaves it. */
  readonly onReveal?: () => void
  readonly onRevealTurnProcess?: (turn: number) => void
}

export interface TranscriptCommandsState {
  readonly findOpen: boolean
  readonly findQuery: string
  readonly findMatchCount: number
  readonly findActiveIndex: number
  readonly findTruncated: boolean
  readonly findFocusTrigger: number
  readonly activeMatchFlowKey: string | null
  readonly onFindQueryChange: (query: string) => void
  readonly onFindNext: () => void
  readonly onFindPrevious: () => void
  readonly onFindClose: () => void
  readonly openFind: () => void
  readonly selectAllOpen: boolean
  readonly selectAllItemCount: number
  readonly selectAllCopied: boolean
  readonly onSelectAllCopy: () => void
  readonly onSelectAllCancel: () => void
}

export function useTranscriptCommands({
  sessionId, enabled = true, entries, nodeStore, groupedView, frameRef, viewport, virtualizer, onReveal, onRevealTurnProcess,
}: UseTranscriptCommandsOptions): TranscriptCommandsState {
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findActiveIndex, setFindActiveIndex] = useState(0)
  /** Steps between matches, so stepping onto a sole match returns to it. */
  const [findJump, setFindJump] = useState(0)
  const [findFocusTrigger, setFindFocusTrigger] = useState(0)
  const [selectAllOpen, setSelectAllOpen] = useState(false)
  const [selectAllCopied, setSelectAllCopied] = useState(false)

  const previousFocusRef = useRef<HTMLElement | null>(null)
  const copiedTimerRef = useRef<number | null>(null)

  // Reset find / select-all when switching sessions or hiding a resident surface.
  useEffect(() => {
    setFindOpen(false)
    setFindQuery('')
    setFindActiveIndex(0)
    setSelectAllOpen(false)
    setSelectAllCopied(false)
    clearCssFindHighlight()
  }, [sessionId, enabled])

  useEffect(() => () => {
    clearCssFindHighlight()
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
  }, [])

  // Lazily build the pure-data text index only while find or select-all is active.
  const textIndex = useMemo<readonly IndexedDocumentEntry[]>(() => {
    if (!findOpen && !selectAllOpen) return []
    return buildDocumentTextIndex(entries, nodeStore, groupedView)
  }, [findOpen, selectAllOpen, entries, nodeStore, groupedView])

  const searchResult = useMemo(() => {
    if (!findOpen || findQuery.length === 0) {
      return { query: findQuery, matches: [] as readonly DocumentSearchMatch[], truncated: false }
    }
    return searchDocumentIndex(textIndex, findQuery)
  }, [findOpen, findQuery, textIndex])

  const clampedActiveIndex = searchResult.matches.length === 0
    ? 0
    : Math.min(findActiveIndex, searchResult.matches.length - 1)
  const activeMatch = searchResult.matches[clampedActiveIndex] ?? null

  const { revealIndex } = virtualizer
  const revealMatch = useCallback((match: DocumentSearchMatch) => {
    const column = viewport.columnElement()
    if (match.turn !== undefined) {
      onRevealTurnProcess?.(match.turn)
    }
    onReveal?.()
    const depth = revealIndex(match.entryIndex, 'center', false)
    if (depth !== null) viewport.scrollToOffset(depth)
    // Highlight after the bounded target slice is mounted synchronously.
    applyMatchDomHighlight(viewport.columnElement(), match)
    if (match.groupKey !== undefined && column !== null) {
      const groupEl = column.querySelector<HTMLElement>(`[data-chat-group-key="${CSS.escape ? CSS.escape(match.groupKey) : match.groupKey}"]`)
      const toggleBtn = groupEl?.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')
      if (toggleBtn !== null && toggleBtn !== undefined) {
        toggleBtn.click()
        queueMicrotask(() => { applyMatchDomHighlight(viewport.columnElement(), match) })
      }
    }
  }, [viewport, revealIndex, onReveal, onRevealTurnProcess])

  // Each step to a match moves the view once. Afterwards the reader scrolls freely, and rows that stream in or load
  // above only re-create the same match.
  const target = !findOpen || activeMatch === null ? null
    : JSON.stringify([findJump, activeMatch.query, activeMatch.entryKey, activeMatch.startOffset])
  const revealedRef = useRef<string | null>(null)
  useEffect(() => {
    if (activeMatch === null || target === null) {
      revealedRef.current = null
      applyMatchDomHighlight(viewport.columnElement(), null)
      return
    }
    if (revealedRef.current === target) return
    revealedRef.current = target
    revealMatch(activeMatch)
  }, [target, activeMatch, revealMatch, viewport])

  // Re-apply active match highlight once the bounded virtual window commits the target row.
  useEffect(() => {
    if (!findOpen || activeMatch === null) return
    applyMatchDomHighlight(viewport.columnElement(), activeMatch)
  }, [findOpen, activeMatch, virtualizer.window.start, virtualizer.window.end, viewport])

  const openFind = useCallback(() => {
    if (!findOpen) {
      const active = document.activeElement
      previousFocusRef.current = active instanceof HTMLElement ? active : null
    }
    setSelectAllOpen(false)
    setFindOpen(true)
    setFindFocusTrigger(n => n + 1)
  }, [findOpen])

  const onFindClose = useCallback(() => {
    setFindOpen(false)
    applyMatchDomHighlight(viewport.columnElement(), null)
    const previous = previousFocusRef.current
    previousFocusRef.current = null
    if (previous !== null && previous.isConnected) {
      previous.focus()
    }
  }, [viewport])

  const onFindQueryChange = useCallback((nextQuery: string) => {
    setFindQuery(nextQuery)
    setFindActiveIndex(0)
  }, [])

  const onFindNext = useCallback(() => {
    const total = searchResult.matches.length
    if (total === 0) return
    setFindActiveIndex(current => (current + 1) % total)
    setFindJump(count => count + 1)
  }, [searchResult.matches.length])

  const onFindPrevious = useCallback(() => {
    const total = searchResult.matches.length
    if (total === 0) return
    setFindActiveIndex(current => (current - 1 + total) % total)
    setFindJump(count => count + 1)
  }, [searchResult.matches.length])

  const copyAllDocumentText = useCallback(() => {
    const index = textIndex.length > 0 ? textIndex : buildDocumentTextIndex(entries, nodeStore, groupedView)
    const plain = collectDocumentPlainText(index)
    void writeClipboardText(plain)
    setSelectAllCopied(true)
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null
      setSelectAllCopied(false)
    }, COPIED_FEEDBACK_MS)
    return plain
  }, [textIndex, entries, nodeStore, groupedView])

  const onSelectAllCancel = useCallback(() => {
    setSelectAllOpen(false)
    setSelectAllCopied(false)
  }, [])

  // Keyboard & copy interception scoped to the Chat viewport (disabled when resident view is hidden).
  // Uses a single persistent document-level listener set per Document so switching
  // resident slots never adds or removes DOM listeners.
  const handlersRef = useRef<TranscriptDocHandlers | null>(null)
  handlersRef.current = !enabled ? null : {
    onKeyDown: (event: KeyboardEvent): void => {
      const frame = frameRef.current
      const isTargetWithinChatScope = (target: EventTarget | null): boolean => {
        if (frame === null) return false
        if (target === document.body || target === document.documentElement || target === null) return true
        if (target instanceof Node) {
          if (frame.contains(target)) return true
          const scroller = frame.closest('[data-conversation-scroll]')
          if (scroller !== null && scroller.contains(target)) return true
        }
        return false
      }
      const command = (event.ctrlKey || event.metaKey) && !event.altKey
      const key = event.key.toLowerCase()

      if (event.key === 'Escape') {
        if (findOpen) {
          event.preventDefault()
          onFindClose()
          return
        }
        if (selectAllOpen) {
          event.preventDefault()
          onSelectAllCancel()
          return
        }
        return
      }

      if (command && key === 'f') {
        if (!isTargetWithinChatScope(event.target)) return
        event.preventDefault()
        event.stopPropagation()
        openFind()
        return
      }

      if (command && key === 'a') {
        if (isEditableTarget(event.target)) return
        if (!isTargetWithinChatScope(event.target)) return
        if (entries.length === 0) return
        event.preventDefault()
        event.stopPropagation()
        window.getSelection()?.removeAllRanges()
        setSelectAllOpen(true)
        setSelectAllCopied(false)
        return
      }

      if (command && key === 'c' && selectAllOpen && !isEditableTarget(event.target)) {
        event.preventDefault()
        event.stopPropagation()
        copyAllDocumentText()
      }
    },
    onCopy: (event: ClipboardEvent): void => {
      if (!selectAllOpen || isEditableTarget(event.target)) return
      const plain = copyAllDocumentText()
      if (event.clipboardData !== null) {
        event.clipboardData.setData('text/plain', plain)
        event.preventDefault()
      }
    },
    onPointerDown: (event: PointerEvent): void => {
      if (!selectAllOpen) return
      const target = event.target
      if (target instanceof Element && target.closest('[data-chat-select-all-bar]') !== null) return
      setSelectAllOpen(false)
      setSelectAllCopied(false)
    },
  }

  useEffect(() => {
    if (typeof document === 'undefined') return
    const registry = ensureDocumentTranscriptListeners(document)
    registry.add(handlersRef)
    return () => {
      registry.delete(handlersRef)
    }
  }, [])

  return {
    findOpen,
    findQuery,
    findMatchCount: searchResult.matches.length,
    findActiveIndex: clampedActiveIndex,
    findTruncated: searchResult.truncated,
    findFocusTrigger,
    activeMatchFlowKey: activeMatch?.flowKey ?? null,
    onFindQueryChange,
    onFindNext,
    onFindPrevious,
    onFindClose,
    openFind,
    selectAllOpen,
    selectAllItemCount: entries.length,
    selectAllCopied,
    onSelectAllCopy: () => { copyAllDocumentText() },
    onSelectAllCancel,
  }
}
