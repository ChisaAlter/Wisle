// @vitest-environment jsdom
/**
 * Targeted tests for TranscriptViewport Fenwick-tree virtualization, document-level
 * Ctrl+F search across unmounted history blocks, and document-level Ctrl+A / Ctrl+C
 * full plain-text copy. What the reader sees while rows change is in transcript-reading.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import { useState } from 'react'
import type { NodeKey, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  DEFAULT_MAX_MOUNTED_BLOCKS, INITIAL_SWITCH_MAX_MOUNTED_BLOCKS, SessionHeightMemory, TranscriptHeightIndex,
} from '../src/client/chat/height-index.ts'
import {
  buildDocumentTextIndex, collectDocumentPlainText, searchDocumentIndex,
} from '../src/client/chat/document-text-index.ts'
import { TranscriptFindBar, TranscriptSelectAllBar } from '../src/client/chat/TranscriptOverlays.tsx'
import { useTranscriptVirtualizer, type TranscriptVirtualizerHandle } from '../src/client/chat/use-transcript-virtualizer.ts'
import { useTranscriptCommands } from '../src/client/chat/use-transcript-commands.ts'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'
import type { MeasuredRow } from '../src/client/chat/use-chat-viewport.ts'
import { ResidentChatView } from '../src/client/chat/ResidentChatView.tsx'
import { createChatStore } from '../src/client/stores.ts'
import { presentationPolicyFor } from '../src/client/presentation-policy.ts'
import type { ChatConversationViewNode } from '../src/client/contract/chat-nodes.ts'
import { EMPTY_CHAT_SNAPSHOT, type ChatSnapshot } from '../src/client/contract/snapshot.ts'
import type {
  ChatScrollPosition, ResidentChatSessionBinding, ResidentChatViewSlotProps,
} from '../src/client/contract/slots.ts'
import { makeFakeNodeStore, makeNode } from './transcript-layout-fixture.client.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('TranscriptHeightIndex (Fenwick Tree)', () => {
  it('locates blocks and updates single-block heights in O(log M) with exact prefix sums', () => {
    const index = new TranscriptHeightIndex()
    const keys = Array.from({ length: 1000 }, (_, i) => `k${i}`)
    index.syncKeys(keys, (_, i) => 50 + (i % 5) * 10)

    // Verify prefix sums against linear accumulation.
    let expected = 0
    for (let i = 0; i < 1000; i++) {
      expect(index.offsetOf(i)).toBe(expected)
      const hit = index.findIndexAtOffset(expected + 1)
      expect(hit).toBe(i)
      expected += 50 + (i % 5) * 10
    }
    expect(index.totalHeight).toBe(expected)

    // Update block 300 from 50 -> 250 (+200 delta).
    const delta = index.updateHeight(300, 250)
    expect(delta).toBe(200)
    expect(index.isMeasured(300)).toBe(true)
    expect(index.totalHeight).toBe(expected + 200)
    expect(index.offsetOf(300)).toBe(index.offsetOf(299) + index.heightOf(299))
    expect(index.offsetOf(301)).toBe(index.offsetOf(300) + 250)
    expect(index.findIndexAtOffset(index.offsetOf(300) + 180)).toBe(300)
    expect(index.findIndexAtOffset(index.offsetOf(300) + 251)).toBe(301)
  })

  it('bounds simultaneously mounted blocks to <= 64 with accurate top/bottom spacers', () => {
    const index = new TranscriptHeightIndex()
    const keys = Array.from({ length: 400 }, (_, i) => `row-${i}`)
    index.syncKeys(keys, () => 40) // 400 * 40 = 16000px

    const mid = index.computeVisibleRange({
      scrollTop: 8000,
      viewportHeight: 800,
      overscanScreens: 0.75,
      maxMountedBlocks: DEFAULT_MAX_MOUNTED_BLOCKS,
    })
    expect(mid.virtualized).toBe(true)
    expect(mid.end - mid.start).toBeLessThanOrEqual(64)
    expect(mid.topSpacer).toBe(index.offsetOf(mid.start))
    expect(mid.bottomSpacer).toBe(index.totalHeight - index.offsetOf(mid.end))
    expect(mid.topSpacer + (mid.end - mid.start) * 40 + mid.bottomSpacer).toBe(index.totalHeight)

    // Tail mode mounts bounded tail without rendering head blocks.
    const tail = index.computeVisibleRange({
      scrollTop: 0,
      viewportHeight: 800,
      followingTail: true,
    })
    expect(tail.end).toBe(400)
    expect(tail.start).toBeGreaterThan(300)
    expect(tail.end - tail.start).toBeLessThanOrEqual(64)
    expect(tail.bottomSpacer).toBe(0)
    expect(tail.topSpacer).toBeGreaterThan(0)
  })

  it('preserves measured heights across tail append and prepend', () => {
    const index = new TranscriptHeightIndex()
    index.syncKeys(['b1', 'b2', 'b3'], () => 100)
    index.updateHeight(1, 240) // b2 measured at 240

    // Pure tail append preserves b2 measurement in O(k log M).
    index.syncKeys(['b1', 'b2', 'b3', 'b4'], () => 80)
    expect(index.heightOf(1)).toBe(240)
    expect(index.isMeasured(1)).toBe(true)
    expect(index.totalHeight).toBe(100 + 240 + 100 + 80)

    // Prepending 2 older blocks preserves measured b2 at new index 3.
    index.syncKeys(['a1', 'a2', 'b1', 'b2', 'b3', 'b4'], () => 120)
    expect(index.indexOfKey('b2')).toBe(3)
    expect(index.heightOf(3)).toBe(240)
    // a1(120) + a2(120) + unmeasured b1(120) = 360
    expect(index.offsetOf(3)).toBe(360)
  })

  it('keeps offsets and lookups exact while rows are appended, removed, and appended again', () => {
    const index = new TranscriptHeightIndex()
    const heightAt = (i: number): number => 20 + (i * 37) % 90
    const expectExact = (count: number, height: (i: number) => number): void => {
      let offset = 0
      for (let i = 0; i < count; i++) {
        expect(index.offsetOf(i)).toBe(offset)
        expect(index.findIndexAtOffset(offset + 1)).toBe(i)
        offset += height(i)
      }
      expect(index.totalHeight).toBe(offset)
    }
    const keysTo = (count: number, prefix = 'k'): string[] => Array.from({ length: count }, (_, i) => `${prefix}${i}`)

    // Crosses the initial capacity and every power of two on the way.
    for (let count = 1; count <= 140; count++) {
      index.syncKeys(keysTo(count), (_, i) => heightAt(i))
      expectExact(count, heightAt)
    }

    index.syncKeys(keysTo(9), (_, i) => heightAt(i))
    index.syncKeys(keysTo(33), (_, i) => heightAt(i))
    expectExact(33, heightAt)

    index.updateHeight(2, 400)
    index.syncKeys(keysTo(70), (_, i) => heightAt(i))
    expectExact(70, i => (i === 2 ? 400 : heightAt(i)))
  })

  it('invalidates SessionHeightMemory when layoutMode or widthBucket changes', () => {
    const memory = new SessionHeightMemory()
    memory.save('s1', 'standard:all', 720, new Map([['a', { height: 120, gap: 16 }]]))
    expect(memory.read('s1', 'standard:all', 720)?.get('a')).toEqual({ height: 120, gap: 16 })
    expect(memory.read('s1', 'compact:all', 720)).toBeUndefined()
    expect(memory.read('s1', 'standard:all', 640)).toBeUndefined()
  })
})

describe('Document-level search index & plain-text collector', () => {
  it('indexes reasoning and response seats once each using the assistant block kind', () => {
    const node = {
      ...makeNode(1, 'assistant-step', 'reply', 1),
      data: { blocks: [{ kind: 'reasoning', text: 'plan' }, { kind: 'text', text: 'reply' }] },
    }
    const key = node.key as NodeKey
    const index = buildDocumentTextIndex([
      { kind: 'node', key, groupPart: 'reasoning' },
      { kind: 'node', key, groupPart: 'response' },
    ], makeFakeNodeStore([node]))
    expect(index.map(row => row.text)).toEqual(['plan', 'reply'])
  })

  it('searches across all entries including unmounted history and collects full plain text', () => {
    const nodes: ChatConversationViewNode[] = []
    const entries: RenderEntry[] = []
    for (let i = 1; i <= 120; i++) {
      const u = makeNode(i * 2 - 1, 'user', i === 5 ? 'find-needle in early history' : `question ${i}`, i)
      const a = makeNode(i * 2, 'assistant-step', i === 115 ? 'another FIND-NEEDLE near tail' : `answer ${i}`, i)
      nodes.push(u, a)
      entries.push({ kind: 'node', key: u.key as NodeKey }, { kind: 'node', key: a.key as NodeKey })
    }
    const store = makeFakeNodeStore(nodes)
    const index = buildDocumentTextIndex(entries, store)
    expect(index).toHaveLength(240)

    const result = searchDocumentIndex(index, 'find-needle')
    expect(result.matches).toHaveLength(2)
    expect(result.matches[0]).toMatchObject({ entryIndex: 8, turn: 5 })
    expect(result.matches[1]).toMatchObject({ entryIndex: 229, turn: 115 })

    const fullText = collectDocumentPlainText(index)
    expect(fullText).toContain('find-needle in early history')
    expect(fullText).toContain('another FIND-NEEDLE near tail')
    expect(fullText).toContain('question 1')
    expect(fullText).toContain('answer 120')
  })
})

describe('Virtualized TranscriptViewport: Ctrl+F across unmounted blocks, and Ctrl+A copy', () => {
  const t = ((key: string, params?: Record<string, unknown>) => {
    if (key === 'chat.find.counter') return `第 ${params?.current} / 共 ${params?.total} 处`
    if (key === 'chat.find.noMatches') return '0 / 0'
    if (key === 'chat.selectAll.banner') return `已选全部对话（共 ${params?.count} 项）`
    if (key === 'chat.selectAll.copy') return '复制全文'
    if (key === 'chat.selectAll.copied') return '已复制'
    if (key === 'chat.selectAll.cancel') return '取消'
    return key
  }) as never

  function VirtualizedHarness({ nodes }: { nodes: readonly ChatConversationViewNode[] }) {
    const [viewport] = useState(() => new ChatViewport())
    const entries: RenderEntry[] = nodes.map(n => ({ kind: 'node', key: n.key as NodeKey }))
    const store = makeFakeNodeStore(nodes)
    const frameRef = { current: null as HTMLDivElement | null }

    const virtualizer = useTranscriptVirtualizer({
      sessionId: 'sess-virt',
      entries,
      nodeStore: store,
      groupedView: undefined,
      layoutMode: 'standard:all',
      initialPosition: null,
      viewport,
      maxMountedBlocks: 20,
    })

    const commands = useTranscriptCommands({
      sessionId: 'sess-virt',
      entries,
      nodeStore: store,
      groupedView: undefined,
      frameRef,
      viewport,
      virtualizer,
    })

    const slice = entries.slice(virtualizer.window.start, virtualizer.window.end)

    return (
      <div ref={el => { frameRef.current = el }} data-testid="frame">
        <TranscriptFindBar
          open={commands.findOpen}
          query={commands.findQuery}
          matchCount={commands.findMatchCount}
          activeIndex={commands.findActiveIndex}
          truncated={commands.findTruncated}
          focusTrigger={commands.findFocusTrigger}
          onQueryChange={commands.onFindQueryChange}
          onNext={commands.onFindNext}
          onPrevious={commands.onFindPrevious}
          onClose={commands.onFindClose}
          t={t}
        />
        <TranscriptSelectAllBar
          open={commands.selectAllOpen}
          itemCount={commands.selectAllItemCount}
          copied={commands.selectAllCopied}
          onCopy={commands.onSelectAllCopy}
          onCancel={commands.onSelectAllCancel}
          t={t}
        />
        <div
          ref={el => {
            if (el !== null) {
              const col = el.querySelector<HTMLElement>('[data-chat-flow]')
              if (col !== null) viewport.attach(el, col)
            }
          }}
          data-testid="scroller"
        >
          <div data-chat-flow="" data-chat-document-selected={commands.selectAllOpen ? 'true' : undefined}>
            {virtualizer.window.topSpacer > 0 && (
              <div data-chat-virtual-spacer="top" style={{ height: virtualizer.window.topSpacer }} />
            )}
            {slice.map(entry => {
              const node = store.get(entry.key)!
              const text = node.kind === 'user'
                ? ((node.data as { content: Array<{ text: string }> }).content[0]?.text ?? '')
                : ((node.data as { blocks: Array<{ text: string }> }).blocks[0]?.text ?? '')
              return (
                <div key={entry.key} data-chat-flow-key={entry.key} data-chat-anchor-key={entry.key}>
                  {text}
                </div>
              )
            })}
            {virtualizer.window.bottomSpacer > 0 && (
              <div data-chat-virtual-spacer="bottom" style={{ height: virtualizer.window.bottomSpacer }} />
            )}
          </div>
        </div>
        <textarea data-testid="composer-input" />
      </div>
    )
  }

  it('finds and mounts unmounted historical blocks via Ctrl+F, navigates matches, and restores focus on Esc', () => {
    const nodes: ChatConversationViewNode[] = []
    for (let i = 1; i <= 80; i++) {
      nodes.push(makeNode(i, 'user', i === 3 ? 'alpha-secret-token early' : i === 78 ? 'alpha-secret-token late' : `message ${i}`, i))
    }
    const view = render(<VirtualizedHarness nodes={nodes} />)

    // Initially tail is mounted (bounded to 20 blocks); early match #3 is NOT in the DOM.
    expect(view.container.querySelectorAll('[data-chat-flow-key]').length).toBeLessThanOrEqual(20)
    expect(view.queryByText('alpha-secret-token early')).toBeNull()
    expect(view.getByText('alpha-secret-token late')).toBeDefined()

    const scroller = view.getByTestId('scroller')
    scroller.tabIndex = 0
    scroller.focus()

    // Trigger Ctrl+F -> floating find bar opens and focuses its input.
    fireEvent.keyDown(scroller, { key: 'f', ctrlKey: true })
    const findInput = view.container.querySelector<HTMLInputElement>('[data-chat-find-input]')!
    expect(findInput).not.toBeNull()
    expect(document.activeElement).toBe(findInput)

    // Search for keyword present in unmounted block #3 and tail block #78.
    fireEvent.change(findInput, { target: { value: 'alpha-secret-token' } })
    expect(view.container.querySelector('[data-chat-find-counter]')?.textContent).toBe('第 1 / 共 2 处')
    // Block #3 is synchronously revealed and mounted inside bounded window!
    expect(view.getByText('alpha-secret-token early')).toBeDefined()
    expect(view.container.querySelectorAll('[data-chat-flow-key]').length).toBeLessThanOrEqual(20)
    expect(view.getByText('alpha-secret-token early').getAttribute('data-chat-find-active-match')).toBe('true')

    // Press Enter -> jumps to match 2 / 2 near tail.
    fireEvent.keyDown(findInput, { key: 'Enter' })
    expect(view.container.querySelector('[data-chat-find-counter]')?.textContent).toBe('第 2 / 共 2 处')
    expect(view.getByText('alpha-secret-token late')).toBeDefined()

    // Press Esc -> closes find bar and restores focus to scroller.
    fireEvent.keyDown(findInput, { key: 'Escape' })
    expect(view.container.querySelector('[data-chat-find-bar]')).toBeNull()
    expect(document.activeElement).toBe(scroller)
  })

  it('moves to a match once, so the reader can scroll away and streamed rows leave them there', () => {
    const nodes = Array.from({ length: 80 }, (_, i) => makeNode(i + 1, 'user', i === 2 ? 'needle' : `message ${i + 1}`, i + 1))
    const view = render(<VirtualizedHarness nodes={nodes} />)
    const scroller = view.getByTestId('scroller')
    const jump = vi.spyOn(ChatViewport.prototype, 'scrollToOffset')
    fireEvent.keyDown(scroller, { key: 'f', ctrlKey: true })
    const findInput = view.container.querySelector<HTMLInputElement>('[data-chat-find-input]')!
    fireEvent.change(findInput, { target: { value: 'needle' } })
    expect(jump).toHaveBeenCalledTimes(1)
    view.rerender(<VirtualizedHarness nodes={[...nodes, makeNode(81, 'user', 'streamed', 81)]} />)
    expect(jump).toHaveBeenCalledTimes(1)
    // Stepping returns to it, even when it is the only match.
    fireEvent.keyDown(findInput, { key: 'Enter' })
    expect(jump).toHaveBeenCalledTimes(2)
  })

  it('intercepts Ctrl+A only outside editable inputs and copies complete unmounted + mounted document text on Ctrl+C', () => {
    const writeText = vi.fn(async (_value: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const nodes = Array.from({ length: 60 }, (_, i) =>
      makeNode(i + 1, 'user', `entry-body-${i + 1}`, i + 1))
    const view = render(<VirtualizedHarness nodes={nodes} />)

    // Ctrl+A inside textarea must NOT trigger document select-all.
    const composer = view.getByTestId('composer-input')
    fireEvent.keyDown(composer, { key: 'a', ctrlKey: true })
    expect(view.container.querySelector('[data-chat-select-all-bar]')).toBeNull()

    // Ctrl+A inside transcript establishes logical document select-all.
    const scroller = view.getByTestId('scroller')
    fireEvent.keyDown(scroller, { key: 'a', ctrlKey: true })
    expect(view.container.querySelector('[data-chat-select-all-bar]')).not.toBeNull()
    expect(view.container.querySelector('[data-chat-flow]')?.getAttribute('data-chat-document-selected')).toBe('true')

    // Ctrl+C copies ALL 60 entries (including unmounted entry-body-1 .. entry-body-40).
    fireEvent.keyDown(scroller, { key: 'c', ctrlKey: true })
    expect(writeText).toHaveBeenCalledTimes(1)
    const copied = writeText.mock.calls[0]![0]
    expect(copied).toContain('entry-body-1')
    expect(copied).toContain('entry-body-30')
    expect(copied).toContain('entry-body-60')

    // Esc exits logical select-all state.
    fireEvent.keyDown(scroller, { key: 'Escape' })
    expect(view.container.querySelector('[data-chat-select-all-bar]')).toBeNull()
  })

  it('keeps ResidentChatView DOM and ChatViewport ResizeObserver resident across A -> B -> blank -> A with <= 8 initial blocks and 0 sync reflows', () => {
    const viewportObservers = new Set<ResizeObserver>()
    class CountingResizeObserver implements ResizeObserver {
      constructor(readonly callback: ResizeObserverCallback) {}
      observe(target: Element): void {
        if (target.hasAttribute('data-chat-flow') || target.hasAttribute('data-conversation-scroll')) {
          viewportObservers.add(this)
        }
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', CountingResizeObserver)

    const makeSessionBinding = (id: string, count: number): ResidentChatSessionBinding => {
      const sessionId = SessionId(id)
      const nodes = Array.from({ length: count }, (_, i) =>
        makeNode(i + 1, i % 2 === 0 ? 'user' : 'assistant-step', `${id}-msg-${i + 1}`, Math.floor(i / 2) + 1))
      const nodeStore = makeFakeNodeStore(nodes)
      const order = nodes.map(n => n.key)
      const navItems = Array.from({ length: Math.ceil(count / 2) }, (_, i) => ({
        turn: i + 1,
        anchorKey: nodes[i * 2]!.key,
        prompt: `${id}-msg-${i * 2 + 1}`,
        response: '',
      }))
      const chatSnapshot: ChatSnapshot = {
        ...EMPTY_CHAT_SNAPSHOT,
        order,
        nodes: nodeStore,
        navigation: { items: () => navItems },
      }
      const sessionStore = createSnapshotStore<SessionSnapshot>({
        sessionId,
        removed: false,
        subagent: null,
        promptError: null,
        lastAgentError: null,
        promptAttempted: true,
        awaitingFirstTurn: false,
        openState: 'open',
        openError: null,
        hasMore: false,
        loadingOlder: false,
        historyLoadStatus: 'idle',
        historyWasPartial: false,
        running: false,
        blank: false,
        pendingSubmissions: [],
      })
      const chatStore = createSnapshotStore(chatSnapshot)
      const convStore = createSnapshotStore({
        views: { get: () => undefined, grouped: () => undefined },
        activeTargets: new Set(['chat']),
      })
      const localStore = createChatStore().create(id)
      return {
        sessionId,
        session: sessionStore,
        chat: chatStore,
        conversation: convStore,
        projection: () => undefined,
        store: localStore.store,
        actions: localStore.actions,
        openFile: async () => {},
        openExternalLink: () => {},
        resolveFilePath: p => p,
        dispatchInteraction: () => null,
        retryHistory: async () => {},
        loadOlder: () => {},
        consumeOlder: () => false,
        loadThrough: async () => {},
        loadImage: Object.assign(async () => '', { peek: () => undefined }),
        chatScroll: { save: () => {}, read: () => null },
        forkAt: () => {},
      }
    }

    const sessionA = makeSessionBinding('sess-a', 80)
    const sessionB = makeSessionBinding('sess-b', 80)
    const bindings = new Map<string, ResidentChatSessionBinding>([
      ['sess-a', sessionA],
      ['sess-b', sessionB],
    ])
    const policy = presentationPolicyFor('standard', 'completion', 'all')

    const baseProps: ResidentChatViewSlotProps = {
      sessionId: SessionId('sess-a'),
      active: true,
      inspectCall: undefined,
      inspectRequest: undefined,
      viewRequest: null,
      openView: () => {},
      completeViewRequest: () => {},
      resolveChatSession: id => (id === undefined ? undefined : bindings.get(id)),
      subscribeChatSessions: () => () => {},
      usePresentation: ((sel: (p: typeof policy) => unknown) => sel(policy)) as never,
      useInteractionIds: ((sel: (ids: readonly string[]) => unknown) => sel([])) as never,
      useSessions: ((sel: (s: { byId: Record<string, undefined>; projectionsBySession: Record<string, undefined> }) => unknown) => sel({ byId: {}, projectionsBySession: {} })) as never,
      useContextMenu: (() => ({ getTriggerProps: () => ({}) })) as never,
      fileDrag: {} as never,
      t: ((key: string) => key) as never,
      SessionProvider: (({ children }: { children?: React.ReactNode }) => <>{children}</>) as never,
      useFactorySlot: (() => () => null) as never,
      renderFactorySlot: (() => null) as never,
      renderSlot: ((name: string, owner: { entries?: readonly RenderEntry[]; virtualWindow?: { start: number; end: number; topSpacer: number; bottomSpacer: number } }) => {
        if (name !== 'conversation.chat.flow' || !owner?.entries) return null
        const win = owner.virtualWindow ?? { start: 0, end: owner.entries.length, topSpacer: 0, bottomSpacer: 0 }
        return (
          <div data-slot="conversation.chat.flow">
            {win.topSpacer > 0 && <div data-chat-virtual-spacer="top" style={{ height: win.topSpacer }} />}
            {owner.entries.slice(win.start, win.end).map(entry => (
              <div key={entry.key} data-chat-flow-key={entry.key} data-chat-anchor-key={entry.key}>
                {entry.key}
              </div>
            ))}
            {win.bottomSpacer > 0 && <div data-chat-virtual-spacer="bottom" style={{ height: win.bottomSpacer }} />}
          </div>
        )
      }) as never,
    } as ResidentChatViewSlotProps

    // Render inside a shared [data-conversation-scroll] host and spy on synchronous layout reads.
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    document.body.appendChild(host)
    let syncRectReads = 0
    const origRect = host.getBoundingClientRect.bind(host)
    vi.spyOn(host, 'getBoundingClientRect').mockImplementation(() => {
      syncRectReads += 1
      return origRect()
    })

    try {
      const view = render(<ResidentChatView {...baseProps} />, { container: host })
      const slotA = host.querySelector<HTMLElement>('[data-chat-resident-slot="sess-a"]')!
      const columnA = slotA.querySelector('[data-chat-flow]')!
      const firstRowA = slotA.querySelector('[data-chat-flow-key]')!

      expect(slotA.hasAttribute('data-chat-resident-active')).toBe(true)
      expect(slotA.hasAttribute('inert')).toBe(false)
      expect(viewportObservers.size).toBe(1)
      expect(syncRectReads).toBe(0)
      const initialRowsA = slotA.querySelectorAll('[data-chat-flow-key]').length
      expect(initialRowsA).toBeGreaterThan(0)
      expect(initialRowsA).toBeLessThanOrEqual(INITIAL_SWITCH_MAX_MOUNTED_BLOCKS)

      // Switch A -> B: A stays mounted behind inert + hidden slot while B mounts in its own LRU slot, 0 sync reflows.
      view.rerender(<ResidentChatView {...baseProps} sessionId={SessionId('sess-b')} active />)
      const slotB = host.querySelector<HTMLElement>('[data-chat-resident-slot="sess-b"]')!
      const columnB = slotB.querySelector('[data-chat-flow]')!
      const firstRowB = slotB.querySelector('[data-chat-flow-key]')!
      expect(slotA.hasAttribute('data-chat-resident-active')).toBe(false)
      expect(slotA.hasAttribute('inert')).toBe(true)
      expect(slotA.querySelector('[data-conversation-overscroll], [data-conversation-scroll-anchor]')).toBeNull()
      expect(slotB.querySelector('[data-conversation-overscroll="none"]')).not.toBeNull()
      expect(slotA.querySelector('[data-chat-flow]')).toBe(columnA)
      expect(slotA.querySelector('[data-chat-flow-key]')).toBe(firstRowA)
      expect(slotB.hasAttribute('data-chat-resident-active')).toBe(true)
      expect(slotB.hasAttribute('inert')).toBe(false)
      expect(viewportObservers.size).toBe(2)
      expect(syncRectReads).toBe(0)
      const rowsB = slotB.querySelectorAll('[data-chat-flow-key]').length
      expect(rowsB).toBeGreaterThan(0)
      expect(rowsB).toBeLessThanOrEqual(INITIAL_SWITCH_MAX_MOUNTED_BLOCKS)

      // Switch B -> blank (inactive): both A and B stay parked with 0 unmounts and 0 sync reflows.
      view.rerender(<ResidentChatView {...baseProps} sessionId={undefined} active={false} />)
      expect(slotA.hasAttribute('inert')).toBe(true)
      expect(slotB.hasAttribute('inert')).toBe(true)
      expect(host.querySelector('[data-conversation-overscroll], [data-conversation-scroll-anchor]')).toBeNull()
      expect(viewportObservers.size).toBe(2)
      expect(syncRectReads).toBe(0)

      // Warm switch blank -> A: A's flow column and row DOM are strictly === (0 unmount, 0 mount, 0 new observer).
      view.rerender(<ResidentChatView {...baseProps} sessionId={SessionId('sess-a')} active />)
      expect(host.querySelector('[data-chat-resident-slot="sess-a"]')).toBe(slotA)
      expect(slotA.hasAttribute('data-chat-resident-active')).toBe(true)
      expect(slotA.hasAttribute('inert')).toBe(false)
      expect(slotA.querySelector('[data-chat-flow]')).toBe(columnA)
      expect(slotA.querySelector('[data-chat-flow-key]')).toBe(firstRowA)
      expect(slotB.querySelector('[data-chat-flow]')).toBe(columnB)
      expect(slotB.querySelector('[data-chat-flow-key]')).toBe(firstRowB)
      expect(viewportObservers.size).toBe(2)
      expect(syncRectReads).toBe(0)
    } finally {
      cleanup()
      host.remove()
      vi.unstubAllGlobals()
    }
  })

  it('preserves the first idle eviction deadline across rapid switches and escalates on backlog', () => {
    const idleCallbacks = new Map<number, () => void>()
    const cancelledIdle: number[] = []
    let nextIdleId = 1
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', (cb: () => void) => {
      const id = nextIdleId++
      idleCallbacks.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelIdleCallback', (id: number) => {
      cancelledIdle.push(id)
      idleCallbacks.delete(id)
    })

    const ids = ['s1', 's2', 's3', 's4', 's5', 's6'] as const
    const makeBinding = (id: string): ResidentChatSessionBinding => {
      const sessionId = SessionId(id)
      const sessionStore = createSnapshotStore<SessionSnapshot>({
        sessionId,
        removed: false,
        subagent: null,
        promptError: null,
        lastAgentError: null,
        promptAttempted: true,
        awaitingFirstTurn: false,
        openState: 'open',
        openError: null,
        hasMore: false,
        loadingOlder: false,
        historyLoadStatus: 'idle',
        historyWasPartial: false,
        running: false,
        blank: false,
        pendingSubmissions: [],
      })
      const chatStore = createSnapshotStore<ChatSnapshot>({
        ...EMPTY_CHAT_SNAPSHOT,
        order: [],
        nodes: makeFakeNodeStore([]),
        navigation: { items: () => [] },
      })
      const convStore = createSnapshotStore({
        views: { get: () => undefined, grouped: () => undefined },
        activeTargets: new Set(['chat']),
      })
      const localStore = createChatStore().create(id)
      return {
        sessionId,
        session: sessionStore,
        chat: chatStore,
        conversation: convStore,
        projection: () => undefined,
        store: localStore.store,
        actions: localStore.actions,
        openFile: async () => {},
        openExternalLink: () => {},
        resolveFilePath: p => p,
        dispatchInteraction: () => null,
        retryHistory: async () => {},
        loadOlder: () => {},
        consumeOlder: () => false,
        loadThrough: async () => {},
        loadImage: Object.assign(async () => '', { peek: () => undefined }),
        chatScroll: { save: () => {}, read: () => null },
        forkAt: () => {},
      }
    }
    const bindings = new Map<string, ResidentChatSessionBinding>(ids.map(id => [id, makeBinding(id)]))
    const policy = presentationPolicyFor('standard', 'completion', 'all')
    const baseProps: ResidentChatViewSlotProps = {
      sessionId: SessionId('s1'),
      active: true,
      inspectCall: undefined,
      inspectRequest: undefined,
      viewRequest: null,
      openView: () => {},
      completeViewRequest: () => {},
      resolveChatSession: id => (id === undefined ? undefined : bindings.get(id)),
      subscribeChatSessions: () => () => {},
      usePresentation: ((sel: (p: typeof policy) => unknown) => sel(policy)) as never,
      useInteractionIds: ((sel: (ids: readonly string[]) => unknown) => sel([])) as never,
      useSessions: ((sel: (s: { byId: Record<string, undefined>; projectionsBySession: Record<string, undefined> }) => unknown) => sel({ byId: {}, projectionsBySession: {} })) as never,
      useContextMenu: (() => ({ getTriggerProps: () => ({}) })) as never,
      fileDrag: {} as never,
      t: ((key: string) => key) as never,
      SessionProvider: (({ children }: { children?: React.ReactNode }) => <>{children}</>) as never,
      useFactorySlot: (() => () => null) as never,
      renderFactorySlot: (() => null) as never,
      renderSlot: (() => null) as never,
    } as ResidentChatViewSlotProps

    const host = document.createElement('div')
    document.body.appendChild(host)
    try {
      const view = render(<ResidentChatView {...baseProps} />, { container: host })
      for (const id of ['s2', 's3', 's4']) {
        view.rerender(<ResidentChatView {...baseProps} sessionId={SessionId(id)} active />)
      }
      expect(idleCallbacks.size).toBe(0)

      // 5th distinct session queues 1 pending eviction via requestIdleCallback.
      view.rerender(<ResidentChatView {...baseProps} sessionId={SessionId('s5')} active />)
      expect(idleCallbacks.size).toBe(1)
      const firstId = [...idleCallbacks.keys()][0]!

      // Reactivating a live slot (s4) keeps the first idle deadline intact.
      view.rerender(<ResidentChatView {...baseProps} sessionId={SessionId('s4')} active />)
      expect(cancelledIdle).toEqual([])
      expect([...idleCallbacks.keys()]).toEqual([firstId])

      // 6th distinct session creates backlog (2 pending) -> cancels idle & schedules setTimeout(..., 0).
      view.rerender(<ResidentChatView {...baseProps} sessionId={SessionId('s6')} active />)
      expect(cancelledIdle).toEqual([firstId])
      expect(idleCallbacks.size).toBe(0)
      act(() => { vi.runAllTimers() })

      const remaining = [...host.querySelectorAll('[data-chat-resident-slot]')].map(el => el.getAttribute('data-chat-resident-slot'))
      expect(remaining).toEqual(['s3', 's4', 's5', 's6'])
    } finally {
      cleanup()
      host.remove()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})

/** Row layout behind the viewport the virtualizer reads: mounted rows have boxes, unmounted ones only spacers. */
class RowLayout {
  top = 0
  following = false
  laidOut = true
  folding = false
  private idle: Array<() => void> = []
  /** Mounted slice of the last commit. */
  slice = { start: 0, end: 0, topSpacer: 0 }

  constructor(
    readonly keys: () => readonly string[],
    readonly heightOf: (key: string) => number,
    readonly gap = 0,
  ) {}

  /** Mounted boxes in transcript coordinates. */
  private boxes(): Array<{ readonly flowKey: string; readonly top: number; readonly height: number }> {
    let y = this.slice.topSpacer
    return this.keys().slice(this.slice.start, this.slice.end).map((flowKey, offset) => {
      const height = this.heightOf(flowKey)
      if (height > 0 && (offset > 0 || this.slice.start === 0) && y > 0) y += this.gap
      const top = y
      y += height
      return { flowKey, top, height }
    })
  }

  measureRows(): MeasuredRow[] {
    return this.boxes().map(({ flowKey, height }, offset) => ({
      flowKey, height, gap: offset === 0 ? (this.slice.start === 0 ? 0 : null) : this.gap,
    }))
  }

  topRow(): { readonly flowKey: string; readonly into: number } | null {
    const row = this.boxes().find(({ top, height }) => height > 0 && top + height > this.top)
    return row === undefined || this.top < this.slice.topSpacer ? null : { flowKey: row.flowKey, into: this.top - row.top }
  }

  transcriptDepth(): number { return this.top }
  holdLeadRow(): void {}
  releaseLeadRow(): void {}
  onFoldIdle(listener: () => void): () => void {
    if (!this.folding) { listener(); return () => {} }
    this.idle.push(listener)
    return () => { this.idle = this.idle.filter(other => other !== listener) }
  }

  get waiting(): number { return this.idle.length }
  settleFolds(): void {
    this.folding = false
    for (const listener of this.idle.splice(0)) listener()
  }
}

describe('mounted slice', () => {
  const viewportHeight = 800
  let sessions = 0

  function renderSlice(heightOf: (key: string) => number, options: {
    readonly following?: boolean
    readonly gap?: number
    readonly initialPosition?: ChatScrollPosition | null
    readonly nodes?: readonly ChatConversationViewNode[]
  } = {}) {
    const nodes = options.nodes ?? Array.from({ length: 120 }, (_, i) => makeNode(i + 1, 'user', `row ${i + 1}`, i + 1))
    const entries: RenderEntry[] = nodes.map(node => ({ kind: 'node', key: node.key as NodeKey }))
    const layout = new RowLayout(() => entries.map(entry => entry.key), heightOf, options.gap)
    layout.following = options.following ?? false
    // Measured heights outlive a Session's view; a fresh Session starts from estimates.
    const sessionId = `slice-${++sessions}`
    const nodeStore = makeFakeNodeStore(nodes)
    const hook = renderHook(({ foldedRows, layoutMode = 'standard:all' }: { foldedRows?: ReadonlySet<string>; layoutMode?: string }) => {
      const handle = useTranscriptVirtualizer({
        sessionId, entries, nodeStore, groupedView: undefined, layoutMode,
        ...foldedRows === undefined ? {} : { foldedRows },
        initialPosition: options.initialPosition ?? null,
        viewport: layout as unknown as ChatViewport,
      })
      layout.slice = handle.window
      return handle
    }, { initialProps: {} })
    const handle = () => hook.result.current
    /** Deliver sizes until the slice rests, as the viewport's commits and observer do. */
    const settle = (): void => {
      for (let round = 0; round < 20; round++) {
        const { window } = handle()
        act(() => { handle().onCommit(); handle().onLayout(viewportHeight, 720) })
        if (handle().window === window) return
      }
      throw new Error('the slice never settled')
    }
    const scrollTo = (top: number, fromReader = true): void => {
      layout.top = top
      act(() => { handle().onScroll(fromReader) })
    }
    const mounted = () => entries.slice(handle().window.start, handle().window.end).map(entry => entry.key as string)
    const renderKeys = (start: number, end: number): Set<string> =>
      new Set(entries.slice(start, end).map((_, offset) => handle().index.keyAt(start + offset)!))
    settle()
    return { ...hook, handle, entries, layout, mounted, renderKeys, scrollTo, settle }
  }

  function expectCovers(handle: TranscriptVirtualizerHandle, top: number): void {
    const { window, index } = handle
    expect(index.offsetOf(window.start)).toBeLessThanOrEqual(top)
    expect(index.offsetOf(window.end)).toBeGreaterThanOrEqual(Math.min(top + viewportHeight, index.totalHeight))
  }

  it.each([['the reader', true], ['the viewport', false]])('covers the viewport wherever %s scrolls', (_, fromReader) => {
    const { handle, layout, scrollTo } = renderSlice(() => 76, { following: true })
    expect(handle().window.end).toBe(120)
    layout.following = false
    const total = handle().index.totalHeight
    for (const top of [total * 0.5, total * 0.25, total * 0.15, 0].map(Math.round)) {
      scrollTo(top, fromReader)
      expectCovers(handle(), top)
    }
    layout.following = true
    scrollTo(total - viewportHeight, false)
    expect(handle().window.end).toBe(120)
  })

  it('covers the viewport when many 20px and 0px rows exceed maxMountedBlocks', () => {
    const index = new TranscriptHeightIndex()
    index.syncKeys(Array.from({ length: 200 }, (_, i) => `tiny-${i}`), (_, i) => (i % 2 === 0 ? 0 : 20))
    const maxMountedBlocks = 16
    for (const query of [{ scrollTop: 0 }, { scrollTop: 600 }, { scrollTop: 1000 }, { scrollTop: 0, followingTail: true }]) {
      const window = index.computeVisibleRange({ viewportHeight, overscanScreens: 0.5, maxMountedBlocks, ...query })
      const top = query.followingTail === true ? index.totalHeight - viewportHeight : query.scrollTop
      expect(index.offsetOf(window.start)).toBeLessThanOrEqual(top)
      expect(index.offsetOf(window.end)).toBeGreaterThanOrEqual(Math.min(top + viewportHeight, index.totalHeight))
      expect(window.end - window.start).toBeGreaterThan(maxMountedBlocks)
    }
  })

  it('covers the viewport after scrolling 1.2 screens away from a revealed row', () => {
    const { handle, layout, scrollTo } = renderSlice(() => 60, { following: true })
    let revealed: number | null = null
    act(() => { revealed = handle().revealIndex(60) })
    expect(revealed).toBe(handle().index.offsetOf(60) - 24)
    expectCovers(handle(), revealed!)
    layout.following = false
    scrollTo(revealed!)
    scrollTo(revealed! + viewportHeight * 1.2)
    expectCovers(handle(), revealed! + viewportHeight * 1.2)
  })

  it('keeps boundary rows mounted while the scroll position wobbles by a row margin', () => {
    const { handle, scrollTo } = renderSlice(() => 76)
    const middle = Math.round(handle().index.totalHeight * 0.5)
    scrollTo(middle)
    const { start, end } = handle().window
    // Every offset within one row margin keeps the visible rows, wherever the overscan boundary falls.
    for (let delta = -40; delta <= 40; delta += 4) {
      scrollTo(middle + delta)
      expectCovers(handle(), middle + delta)
      expect(Math.abs(handle().window.start - start)).toBeLessThanOrEqual(1)
      expect(Math.abs(handle().window.end - end)).toBeLessThanOrEqual(1)
    }
    scrollTo(middle + viewportHeight)
    expect(handle().window.start).toBeGreaterThan(start)
    expectCovers(handle(), middle + viewportHeight)
  })

  it.each([
    ['rows shorter than estimated', 12, viewportHeight], ['a taller viewport', 76, 2000],
  ])('commits uncovered rows before returning after a scroll and after %s', (_, height, tall) => {
    const heights = new Map<string, number>()
    const { handle, layout, entries, mounted } = renderSlice(key => heights.get(key) ?? 76)
    // Outside act: a deferred commit would leave the viewport uncovered here.
    layout.top = handle().index.offsetOf(60)
    handle().onScroll(true)
    handle().cover()
    expectCovers(handle(), layout.top)
    for (const key of mounted()) heights.set(key, height)
    // The viewport holds the row being read where it was.
    layout.top = layout.slice.topSpacer + (60 - layout.slice.start) * height
    handle().onLayout(tall, 720)
    handle().cover()
    expect(mounted()).toContain(entries[60]!.key)
    const { window, index } = handle()
    expect(index.offsetOf(window.start)).toBeLessThanOrEqual(index.offsetOf(60))
    expect(index.offsetOf(window.end)).toBeGreaterThanOrEqual(Math.min(index.offsetOf(60) + tall, index.totalHeight))
  })

  it('keeps the row being read mounted when rows above it measure taller than estimated', () => {
    const heights = new Map<string, number>()
    const { handle, layout, entries, scrollTo, settle } = renderSlice(key => heights.get(key) ?? 76)
    scrollTo(handle().index.offsetOf(60))
    const { window } = handle()
    heights.set(entries[window.start]!.key, 6000)
    // The viewport holds the visible row, so the scroller has already moved by the time sizes arrive.
    layout.top += 6000 - 76
    settle()
    expect(layout.topRow()?.flowKey).toBe(entries[60]!.key)
    expectCovers(handle(), layout.top)
  })

  it('counts row margins in offsets and gives the first mounted row its missing margin', () => {
    const { handle, scrollTo, settle } = renderSlice(() => 100, { gap: 16 })
    // Visit every row so that none is estimated.
    for (let top = 0; top < 120 * 116; top += 400) { scrollTo(top); settle() }
    const { index } = handle()
    expect(index.totalHeight).toBe(100 + 119 * 116)
    scrollTo(index.offsetOf(60))
    const { window } = handle()
    expect(window.start).toBeGreaterThan(0)
    expect(window.topSpacer).toBe(index.offsetOf(window.start) + 16)
  })

  it('opens around a saved row before any size is known', () => {
    const { result } = renderHook(() => {
      const nodes = Array.from({ length: 120 }, (_, i) => makeNode(i + 1, 'user', 'word '.repeat(400), i + 1))
      return useTranscriptVirtualizer({
        sessionId: `slice-${++sessions}`,
        entries: nodes.map(node => ({ kind: 'node', key: node.key as NodeKey })),
        nodeStore: makeFakeNodeStore(nodes), groupedView: undefined, layoutMode: 'standard:all',
        // Deep inside a row whose real height exceeds its estimate.
        initialPosition: { anchorKey: 'node:user:70', anchorTop: -9_000, scrollTop: 50_000 },
        viewport: new RowLayout(() => [], () => 0) as unknown as ChatViewport,
      })
    })
    const { window } = result.current
    expect(window.start).toBeLessThanOrEqual(69)
    expect(window.end).toBeGreaterThan(69)
    expect(window.end - window.start).toBeLessThanOrEqual(INITIAL_SWITCH_MAX_MOUNTED_BLOCKS)
  })

  it('leaves heights and the reading place alone while the transcript has no layout', () => {
    const { handle, layout, scrollTo, settle } = renderSlice(() => 100)
    scrollTo(handle().index.offsetOf(60))
    settle()
    const { window } = handle()
    const total = handle().index.totalHeight
    layout.laidOut = false
    layout.top = 0
    vi.spyOn(layout, 'measureRows').mockReturnValue([])
    act(() => { handle().onCommit(); handle().onLayout(0, 0) })
    expect(handle().index.totalHeight).toBe(total)
    expect(handle().window).toBe(window)
  })

  it('restores the heights a display mode had when the reader returns to it', () => {
    let height = 100
    const { handle, rerender, layout, settle, scrollTo } = renderSlice(() => height)
    const visitAll = (): void => { for (let top = 0; top < 120 * height; top += 400) { scrollTo(top); settle() } }
    visitAll()
    expect(handle().index.totalHeight).toBe(120 * 100)
    height = 300
    rerender({ layoutMode: 'verbose:all' })
    visitAll()
    expect(handle().index.totalHeight).toBe(120 * 300)
    height = 100
    layout.top = 0
    rerender({ layoutMode: 'standard:all' })
    expect(handle().index.totalHeight).toBe(120 * 100)
  })

  it('takes unmounted rows of a folded Turn out of the layout and puts them back when it opens', () => {
    const { handle, rerender, renderKeys, scrollTo, settle } = renderSlice(() => 100)
    for (let top = 0; top <= 8_000; top += 400) { scrollTo(top); settle() }
    expect(handle().window.start).toBeGreaterThan(20)
    const { start, topSpacer } = handle().window
    rerender({ foldedRows: renderKeys(5, 15) })
    expect(handle().window.topSpacer).toBe(topSpacer - 1_000)
    expect(handle().window.start).toBe(start)
    rerender({ foldedRows: new Set() })
    expect(handle().window.topSpacer).toBe(topSpacer)
  })

  it('mounts the rows a fold uncovers and leaves the slice alone until every fold of it ends', () => {
    const { handle, rerender, layout, mounted, renderKeys, scrollTo, settle } = renderSlice(() => 100)
    for (let top = 0; top <= 6_000; top += 400) { scrollTo(top); settle() }
    const before = mounted()
    const { start } = handle().window
    const folded = renderKeys(start, start + before.length - 2)
    layout.folding = true
    rerender({ foldedRows: folded })
    const during = mounted()
    expect(during).toEqual(expect.arrayContaining(before))
    // The closing rows end at zero height, so the reading line lands on rows above them.
    expect(during.length).toBeGreaterThan(before.length)
    // Another row folds before the first ones come to rest.
    rerender({ foldedRows: new Set([...folded, ...renderKeys(0, 1)]) })
    expect(layout.waiting).toBe(1)
    expect(mounted()).toEqual(expect.arrayContaining(before))
    act(() => { layout.settleFolds() })
    scrollTo(0)
    expect(mounted()).not.toContain(before.at(-1))
  })

  it('disables native scroll anchoring on virtual spacers only', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../src/client/chat/ChatView.module.css'), 'utf8')
    const start = css.indexOf('.virtualSpacer {')
    expect(start).toBeGreaterThanOrEqual(0)
    const rule = css.slice(start, css.indexOf('}', start) + 1)
    expect(rule).toContain('overflow-anchor: none;')
  })
})
