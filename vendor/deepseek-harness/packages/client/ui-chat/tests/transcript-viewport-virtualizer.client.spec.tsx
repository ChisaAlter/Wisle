// @vitest-environment jsdom
/**
 * Targeted tests for Stage 3 TranscriptViewport Fenwick-tree virtualization,
 * prepend anchor compensation, document-level Ctrl+F search across unmounted
 * history blocks, and document-level Ctrl+A / Ctrl+C full plain-text copy.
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
import { useTranscriptVirtualizer } from '../src/client/chat/use-transcript-virtualizer.ts'
import { useTranscriptCommands } from '../src/client/chat/use-transcript-commands.ts'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'
import { ResidentChatView } from '../src/client/chat/ResidentChatView.tsx'
import { createChatStore } from '../src/client/stores.ts'
import { presentationPolicyFor } from '../src/client/presentation-policy.ts'
import type { ChatConversationViewNode } from '../src/client/contract/chat-nodes.ts'
import { EMPTY_CHAT_SNAPSHOT, type ChatNodeStore, type ChatSnapshot } from '../src/client/contract/snapshot.ts'
import type { ResidentChatSessionBinding, ResidentChatViewSlotProps } from '../src/client/contract/slots.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function makeNode(seq: number, kind: 'user' | 'assistant-step', text: string, turn: number): ChatConversationViewNode {
  const key = `node:${kind}:${seq}`
  return {
    key,
    id: String(seq),
    kind,
    target: 'chat',
    anchorSeq: seq,
    visibility: 'visible',
    location: {
      kind: 'turn',
      turn: {
        turn,
        status: 'closed',
        start: undefined,
        end: undefined,
        steps: [],
        data: {
          get: () => undefined,
          source: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
        },
      },
    },
    data: kind === 'user'
      ? { source: { kind: 'user' }, content: [{ type: 'text', text }] }
      : { status: 'settled', turn, step: 1, blocks: [{ kind: 'text', text }], time: seq * 1000 },
  }
}

function makeFakeNodeStore(nodes: readonly ChatConversationViewNode[]): ChatNodeStore {
  const map = new Map(nodes.map(n => [n.key, n]))
  return {
    get: key => map.get(key),
    source: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
    bottomSource: () => ({ getSnapshot: () => false, subscribe: () => () => {} }),
    turnDataSource: () => ({ getSnapshot: () => [], subscribe: () => () => {} }),
    processSource: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
    values: () => [...map.values()],
  }
}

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

  it('preserves measured heights across tail append and computes exact prepend height compensation', () => {
    const index = new TranscriptHeightIndex()
    index.syncKeys(['b1', 'b2', 'b3'], () => 100)
    index.updateHeight(1, 240) // b2 measured at 240

    // Pure tail append preserves b2 measurement in O(k log M).
    const appendRes = index.syncKeys(['b1', 'b2', 'b3', 'b4'], () => 80)
    expect(appendRes.kind).toBe('append')
    expect(index.heightOf(1)).toBe(240)
    expect(index.isMeasured(1)).toBe(true)
    expect(index.totalHeight).toBe(100 + 240 + 100 + 80)

    // Prepend 2 older blocks reports exact prependedHeight and preserves measured b2 at new index 3.
    const prependRes = index.syncKeys(['a1', 'a2', 'b1', 'b2', 'b3', 'b4'], () => 120)
    expect(prependRes.kind).toBe('prepend')
    expect(prependRes.prependedCount).toBe(2)
    expect(prependRes.prependedHeight).toBe(240)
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
    memory.save('s1', 'standard:all', 720, new Map([['a', 120]]))
    expect(memory.read('s1', 'standard:all', 720)?.get('a')).toBe(120)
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

describe('Virtualized TranscriptViewport: prepend compensation, Ctrl+F across unmounted blocks, and Ctrl+A copy', () => {
  const t = ((key: string, params?: Record<string, unknown>) => {
    if (key === 'chat.find.counter') return `第 ${params?.current} / 共 ${params?.total} 处`
    if (key === 'chat.find.noMatches') return '0 / 0'
    if (key === 'chat.selectAll.banner') return `已选全部对话（共 ${params?.count} 项）`
    if (key === 'chat.selectAll.copy') return '复制全文'
    if (key === 'chat.selectAll.copied') return '已复制'
    if (key === 'chat.selectAll.cancel') return '取消'
    return key
  }) as never

  function VirtualizedHarness({ initialNodes, initialFollowing = true }: {
    initialNodes: readonly ChatConversationViewNode[]
    initialFollowing?: boolean
  }) {
    const [nodes, setNodes] = useState(initialNodes)
    const [followingTail, setFollowingTail] = useState(initialFollowing)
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
      followingTail,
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
        <button type="button" data-testid="prepend-btn" onClick={() => {
          setFollowingTail(false)
          const prepended = Array.from({ length: 10 }, (_, i) =>
            makeNode(i + 1, 'user', `older prepended ${i}`, i + 1))
          setNodes(prev => [...prepended, ...prev])
        }}>prepend</button>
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
    const view = render(<VirtualizedHarness initialNodes={nodes} />)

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

  it('intercepts Ctrl+A only outside editable inputs and copies complete unmounted + mounted document text on Ctrl+C', () => {
    const writeText = vi.fn(async (_value: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    const nodes = Array.from({ length: 60 }, (_, i) =>
      makeNode(i + 1, 'user', `entry-body-${i + 1}`, i + 1))
    const view = render(<VirtualizedHarness initialNodes={nodes} />)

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

  it('compensates scrollTop on history prepend so reader anchor stays within <= 2px', () => {
    const nodes = Array.from({ length: 60 }, (_, i) =>
      makeNode(100 + i, 'user', `turn-row-${i + 1}`, 100 + i))
    const view = render(<VirtualizedHarness initialNodes={nodes} initialFollowing={false} />)
    const scroller = view.getByTestId('scroller')
    Object.defineProperty(scroller, 'scrollHeight', { value: 12000, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true })
    scroller.scrollTop = 1000

    act(() => {
      fireEvent.click(view.getByTestId('prepend-btn'))
    })

    // 10 prepended blocks (each 76px estimated: 52 + 1*24) must shift scrollTop upward by the exact prependedHeight.
    expect(scroller.scrollTop).toBeGreaterThan(1000)
    const expectedShift = 10 * 76
    expect(Math.abs(scroller.scrollTop - (1000 + expectedShift))).toBeLessThanOrEqual(2)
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
})

describe('scrolling away from the tail keeps the visible range mounted', () => {
  const viewportHeight = 800

  function renderScrollHook(initialFollowing: boolean) {
    const nodes: ChatConversationViewNode[] = Array.from({ length: 120 }, (_, i) =>
      makeNode(i + 1, i % 2 === 0 ? 'user' : 'assistant-step', `message ${i + 1}`, Math.floor(i / 2) + 1))
    const entries: RenderEntry[] = nodes.map(node => ({ kind: 'node', key: node.key as NodeKey }))
    const nodeStore = makeFakeNodeStore(nodes)
    const viewport = new ChatViewport()
    const hook = renderHook(
      ({ followingTail }: { followingTail: boolean }) => useTranscriptVirtualizer({
        sessionId: 'sess-scroll',
        entries,
        nodeStore,
        groupedView: undefined,
        layoutMode: 'standard:all',
        followingTail,
        viewport,
      }),
      { initialProps: { followingTail: initialFollowing } },
    )
    return { ...hook, entries }
  }

  function expectCoversViewport(result: { current: ReturnType<typeof useTranscriptVirtualizer> }, top: number): void {
    const { window, index } = result.current
    expect(index.offsetOf(window.start)).toBeLessThanOrEqual(top)
    expect(index.offsetOf(window.end)).toBeGreaterThanOrEqual(
      Math.min(top + viewportHeight, index.totalHeight),
    )
  }

  it('keeps covering the viewport after followingTail turns false and the reader scrolls up', () => {
    const { result, rerender } = renderScrollHook(true)
    act(() => { result.current.onViewportResize(viewportHeight, 720) })
    rerender({ followingTail: false })

    const total = result.current.index.totalHeight
    for (const top of [Math.round(total * 0.5), Math.round(total * 0.25), 0]) {
      act(() => { result.current.onScrollTop(top, true) })
      expectCoversViewport(result, top)
    }
  })

  it('covers the viewport when scrolling up while followingTail is still true', () => {
    const { result } = renderScrollHook(true)
    act(() => { result.current.onViewportResize(viewportHeight, 720) })

    const top = Math.round(result.current.index.totalHeight * 0.15)
    act(() => { result.current.onScrollTop(top, true) })
    expectCoversViewport(result, top)
  })

  it('resumes the tail window only after landing at the bottom', () => {
    const { result, rerender, entries } = renderScrollHook(true)
    act(() => { result.current.onViewportResize(viewportHeight, 720) })
    rerender({ followingTail: false })

    const total = result.current.index.totalHeight
    const top = Math.round(total * 0.5)
    act(() => { result.current.onScrollTop(top, true) })
    expectCoversViewport(result, top)

    // followingTail turns true before a smooth landing still follows the reader's real position.
    rerender({ followingTail: true })
    const midTop = Math.round(total * 0.6)
    act(() => { result.current.onScrollTop(midTop, true) })
    expectCoversViewport(result, midTop)

    act(() => { result.current.onTailLanding() })
    expect(result.current.window.end).toBe(entries.length)
  })

  it('covers the viewport after a programmatic scroll echo', () => {
    const { result, rerender } = renderScrollHook(true)
    act(() => { result.current.onViewportResize(viewportHeight, 720) })
    rerender({ followingTail: false })

    const top = Math.round(result.current.index.totalHeight * 0.5)
    act(() => { result.current.onScrollTop(top, false) })
    expectCoversViewport(result, top)
  })

  it('covers the real viewport when many 20px and 0px rows exceed maxMountedBlocks', () => {
    const index = new TranscriptHeightIndex()
    const keys = Array.from({ length: 200 }, (_, i) => `tiny-${i}`)
    index.syncKeys(keys, (_, i) => (i % 2 === 0 ? 0 : 20))
    const maxMountedBlocks = 16

    for (const top of [0, 600, 1000]) {
      const window = index.computeVisibleRange({
        scrollTop: top,
        viewportHeight,
        overscanScreens: 0.5,
        maxMountedBlocks,
      })
      expect(index.offsetOf(window.start)).toBeLessThanOrEqual(top)
      expect(index.offsetOf(window.end)).toBeGreaterThanOrEqual(
        Math.min(top + viewportHeight, index.totalHeight),
      )
      expect(window.end - window.start).toBeGreaterThan(maxMountedBlocks)
    }

    const tailTop = Math.max(0, index.totalHeight - viewportHeight)
    const tail = index.computeVisibleRange({
      scrollTop: 0,
      viewportHeight,
      followingTail: true,
      overscanScreens: 0.5,
      maxMountedBlocks,
    })
    expect(index.offsetOf(tail.start)).toBeLessThanOrEqual(tailTop)
    expect(index.offsetOf(tail.end)).toBeGreaterThanOrEqual(
      Math.min(tailTop + viewportHeight, index.totalHeight),
    )
    expect(tail.end - tail.start).toBeGreaterThan(maxMountedBlocks)
  })

  it('covers the viewport after scrolling 1.2 screens away from a revealed index', () => {
    const { result, entries } = renderScrollHook(true)
    act(() => { result.current.onViewportResize(viewportHeight, 720) })
    act(() => {
      result.current.onBlocksResize(entries.map(entry => ({ flowKey: entry.key, height: 60 })))
    })

    let revealedTop = 0
    act(() => { revealedTop = result.current.revealIndex(60) ?? 0 })
    const top = revealedTop + viewportHeight * 1.2
    act(() => { result.current.onScrollTop(top, true) })
    expectCoversViewport(result, top)
  })

  function createAttachedViewport() {
    const scroller = document.createElement('div')
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: viewportHeight })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 20000 })
    const column = document.createElement('div')
    column.dataset.chatFlow = ''
    scroller.appendChild(column)
    document.body.appendChild(scroller)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, viewportHeight))
    const viewport = new ChatViewport()
    viewport.attach(scroller, column)
    return {
      scroller,
      column,
      viewport,
      dispose: () => {
        viewport.detach()
        scroller.remove()
      },
    }
  }

  function makePrependFixtures() {
    const prependedCount = 10
    const prependedNodes = Array.from({ length: prependedCount }, (_, i) =>
      makeNode(i + 1, 'user', `older message ${i + 1}`, i + 1))
    const baseNodes = Array.from({ length: 120 }, (_, i) =>
      makeNode(1000 + i, i % 2 === 0 ? 'user' : 'assistant-step', `message ${i + 1}`, 1000 + i))
    const allNodes = [...prependedNodes, ...baseNodes]
    const nodeStore = makeFakeNodeStore(allNodes)
    const entriesAfter: RenderEntry[] = allNodes.map(node => ({ kind: 'node', key: node.key as NodeKey }))
    const entriesBefore = entriesAfter.slice(prependedCount)
    return { nodeStore, entriesBefore, entriesAfter, prependedCount }
  }

  function renderDynamicHook(
    initialEntries: readonly RenderEntry[],
    nodeStore: ChatNodeStore,
    viewport: ChatViewport,
    initialFollowing: boolean,
    sessionId = 'sess-prepend',
  ) {
    const renders: Array<{ count: number; window: ReturnType<typeof useTranscriptVirtualizer>['window'] }> = []
    const hook = renderHook(
      ({ entries, followingTail, foldedRows, layoutMode = 'standard:all' }: {
        entries: readonly RenderEntry[]
        followingTail: boolean
        foldedRows?: ReadonlySet<string>
        layoutMode?: string
      }) => {
        const handle = useTranscriptVirtualizer({
          sessionId,
          entries,
          ...foldedRows === undefined ? {} : { foldedRows },
          nodeStore,
          groupedView: undefined,
          layoutMode,
          followingTail,
          viewport,
        })
        renders.push({ count: entries.length, window: handle.window })
        return handle
      },
      { initialProps: { entries: initialEntries, followingTail: initialFollowing } },
    )
    return { ...hook, renders }
  }

  it('keeps the old visible key on the first prepend commit and settles once', () => {
    const fixture = createAttachedViewport()
    try {
      const { nodeStore, entriesBefore, entriesAfter, prependedCount } = makePrependFixtures()
      const { result, rerender, renders } = renderDynamicHook(entriesBefore, nodeStore, fixture.viewport, true)
      act(() => { result.current.onViewportResize(viewportHeight, 720) })
      rerender({ entries: entriesBefore, followingTail: false })

      const scrollTop = 2000
      fixture.scroller.scrollTop = scrollTop
      act(() => { result.current.onScrollTop(scrollTop, true) })
      const visibleIndex = result.current.index.findIndexAtOffset(scrollTop + 600)
      const visibleKey = entriesBefore[visibleIndex]!.key

      renders.length = 0
      rerender({ entries: entriesAfter, followingTail: false })
      const firstAfterPrepend = renders.find(entry => entry.count === entriesAfter.length)
      expect(firstAfterPrepend).toBeDefined()
      const firstWindow = firstAfterPrepend!.window
      expect(entriesAfter.slice(firstWindow.start, firstWindow.end).map(entry => entry.key)).toContain(visibleKey)

      const prependedHeight = result.current.index.offsetOf(prependedCount)
      expect(fixture.scroller.scrollTop).toBeCloseTo(scrollTop + prependedHeight, 1)
      act(() => { result.current.settlePrepend() })
      act(() => { result.current.settlePrepend() })
      expect(fixture.scroller.scrollTop).toBeCloseTo(scrollTop + prependedHeight, 1)
    } finally {
      cleanup()
      fixture.dispose()
    }
  })

  it('keeps the native anchor position when the layout flush already compensated the prepend', () => {
    vi.stubGlobal('CSS', { supports: () => true })
    const fixture = createAttachedViewport()
    try {
      const { nodeStore, entriesBefore, entriesAfter } = makePrependFixtures()
      const { result, rerender } = renderDynamicHook(entriesBefore, nodeStore, fixture.viewport, true)
      act(() => { result.current.onViewportResize(viewportHeight, 720) })
      rerender({ entries: entriesBefore, followingTail: false })
      act(() => { result.current.onScrollTop(300, true) })

      // The render reads the clean pre-commit position. Chromium then applies scroll anchoring inside the
      // layout forced by the first read after the rows are committed.
      const nativeShift = 900
      let top = 300
      let reads = 0
      Object.defineProperty(fixture.scroller, 'scrollTop', {
        configurable: true,
        get: () => {
          reads += 1
          if (reads === 2) top += nativeShift
          return top
        },
        set: (next: number) => { top = next },
      })
      rerender({ entries: entriesAfter, followingTail: false })
      expect(reads).toBeGreaterThanOrEqual(2)
      expect(fixture.scroller.scrollTop).toBe(300 + nativeShift)
      expectCoversViewport(result, 300 + nativeShift)
    } finally {
      cleanup()
      vi.unstubAllGlobals()
      fixture.dispose()
    }
  })

  it('does not stack pending prepend compensation with the DOM paging anchor', () => {
    const fixture = createAttachedViewport()
    try {
      const { nodeStore, entriesBefore, entriesAfter, prependedCount } = makePrependFixtures()
      const anchor = document.createElement('div')
      anchor.dataset.chatPagingAnchor = ''
      anchor.dataset.chatAnchorKey = 'anchor-key'
      anchor.dataset.chatFlowKey = 'anchor-key'
      anchor.dataset.chatTurn = '1'
      anchor.textContent = 'anchor'
      fixture.column.appendChild(anchor)

      const startScrollTop = 2000
      let anchorDocumentTop = startScrollTop
      vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(() =>
        new DOMRect(0, anchorDocumentTop - fixture.scroller.scrollTop, 500, 76))
      fixture.scroller.scrollTop = startScrollTop
      expect(fixture.viewport.beginHistoryPrepend()).toBe(true)

      const { result, rerender, renders } = renderDynamicHook(entriesBefore, nodeStore, fixture.viewport, true)
      act(() => { result.current.onViewportResize(viewportHeight, 720) })
      rerender({ entries: entriesBefore, followingTail: false })
      fixture.scroller.scrollTop = startScrollTop
      act(() => { result.current.onScrollTop(startScrollTop, true) })
      const visibleIndex = result.current.index.findIndexAtOffset(startScrollTop + 600)
      const visibleKey = entriesBefore[visibleIndex]!.key

      renders.length = 0
      rerender({ entries: entriesAfter, followingTail: false })
      const prependedHeight = result.current.index.offsetOf(prependedCount)
      const firstAfterPrepend = renders.find(entry => entry.count === entriesAfter.length)
      const firstWindow = firstAfterPrepend!.window
      expect(entriesAfter.slice(firstWindow.start, firstWindow.end).map(entry => entry.key)).toContain(visibleKey)

      anchorDocumentTop += prependedHeight
      expect(fixture.scroller.scrollTop).toBeCloseTo(startScrollTop + prependedHeight, 1)
      const landing = fixture.viewport.finishHistoryPrepend()
      expect(landing).not.toBeNull()
      expect(fixture.scroller.scrollTop).toBeCloseTo(startScrollTop + prependedHeight, 1)
    } finally {
      cleanup()
      fixture.dispose()
    }
  })

  it('skips onBlocksResize scroll compensation when native anchoring already moved the scroller', () => {
    const fixture = createAttachedViewport()
    try {
      const nodes = Array.from({ length: 120 }, (_, i) => makeNode(i + 1, 'user', `row ${i + 1}`, i + 1))
      const nodeStore = makeFakeNodeStore(nodes)
      const entries: RenderEntry[] = nodes.map(node => ({ kind: 'node', key: node.key as NodeKey }))
      const { result, rerender } = renderDynamicHook(entries, nodeStore, fixture.viewport, true)
      act(() => { result.current.onViewportResize(viewportHeight, 720) })
      act(() => {
        result.current.onBlocksResize(entries.map(entry => ({ flowKey: entry.key, height: 120 })))
      })
      rerender({ entries, followingTail: false })
      fixture.scroller.scrollTop = 2400
      act(() => { result.current.onScrollTop(2400, true) })

      fixture.scroller.scrollTop = 2450
      act(() => {
        result.current.onBlocksResize([{ flowKey: entries[5]!.key, height: 1500 }])
      })
      expect(fixture.scroller.scrollTop).toBeCloseTo(2450, 1)
      expect(result.current.index.heightOf(5)).toBe(1500)
    } finally {
      cleanup()
      fixture.dispose()
    }
  })

  it('compensates the full delta for an above-viewport row growing from 120px to 1500px', () => {
    const fixture = createAttachedViewport()
    try {
      const nodes = Array.from({ length: 120 }, (_, i) => makeNode(i + 1, 'user', `row ${i + 1}`, i + 1))
      const nodeStore = makeFakeNodeStore(nodes)
      const entries: RenderEntry[] = nodes.map(node => ({ kind: 'node', key: node.key as NodeKey }))
      const { result, rerender } = renderDynamicHook(entries, nodeStore, fixture.viewport, true)
      act(() => { result.current.onViewportResize(viewportHeight, 720) })
      act(() => {
        result.current.onBlocksResize(entries.map(entry => ({ flowKey: entry.key, height: 120 })))
      })
      rerender({ entries, followingTail: false })
      fixture.scroller.scrollTop = 1000
      act(() => { result.current.onScrollTop(1000, true) })

      act(() => {
        result.current.onBlocksResize([{ flowKey: entries[0]!.key, height: 220 }])
      })
      expect(fixture.scroller.scrollTop).toBeCloseTo(1100, 1)
      act(() => {
        result.current.onBlocksResize([{ flowKey: entries[5]!.key, height: 1500 }])
      })
      expect(fixture.scroller.scrollTop).toBeCloseTo(2480, 1)
      expect(result.current.index.heightOf(5)).toBe(1500)
    } finally {
      cleanup()
      fixture.dispose()
    }
  })

  it('does not compensate the first measurement of rows an anchor alignment already laid out', () => {
    const fixture = createAttachedViewport()
    try {
      const nodes = Array.from({ length: 120 }, (_, i) => makeNode(i + 1, 'user', `row ${i + 1}`, i + 1))
      const nodeStore = makeFakeNodeStore(nodes)
      const entries: RenderEntry[] = nodes.map(node => ({ kind: 'node', key: node.key as NodeKey }))
      const { result } = renderDynamicHook(entries, nodeStore, fixture.viewport, false)
      act(() => { result.current.onViewportResize(viewportHeight, 720) })
      const top = Math.round(result.current.index.offsetOf(60))
      fixture.scroller.scrollTop = top
      act(() => { result.current.onScrollTop(top, true) })
      const above = result.current.window.start
      expect(above).toBeLessThan(59)

      // The alignment used the row's real 1500px layout while the index still held an estimate.
      act(() => { result.current.onAnchorAligned() })
      act(() => { result.current.onBlocksResize([{ flowKey: entries[above]!.key, height: 1500 }]) })
      expect(fixture.scroller.scrollTop).toBe(top)

      // Later growth of the same row is a real layout change.
      act(() => { result.current.onScrollTop(top, false) })
      const settledTop = fixture.scroller.scrollTop + 1500
      fixture.scroller.scrollTop = settledTop
      act(() => { result.current.onScrollTop(settledTop, false) })
      act(() => { result.current.onBlocksResize([{ flowKey: entries[above]!.key, height: 1600 }]) })
      expect(fixture.scroller.scrollTop).toBe(settledTop + 100)
    } finally {
      cleanup()
      fixture.dispose()
    }
  })

  it('keeps boundary rows mounted while the scroll position wobbles by a row margin', () => {
    const { result, rerender } = renderScrollHook(true)
    act(() => { result.current.onViewportResize(viewportHeight, 720) })
    rerender({ followingTail: false })
    const { index } = result.current
    const middle = Math.round(index.totalHeight * 0.5)
    act(() => { result.current.onScrollTop(middle, true) })
    const { start, end } = result.current.window
    // Every offset within one row margin keeps the slice, wherever the overscan boundary falls.
    for (let delta = -40; delta <= 40; delta += 4) {
      act(() => { result.current.onScrollTop(middle + delta, true) })
      expect([result.current.window.start, result.current.window.end]).toEqual([start, end])
      expectCoversViewport(result, middle + delta)
    }
    act(() => { result.current.onScrollTop(middle + viewportHeight, true) })
    expect(result.current.window.start).toBeGreaterThan(start)
    expectCoversViewport(result, middle + viewportHeight)
  })

  it('commits an uncovered scroll window synchronously before onScrollTop returns', () => {
    const { result, rerender } = renderScrollHook(true)
    act(() => { result.current.onViewportResize(viewportHeight, 720) })
    rerender({ followingTail: false })

    const top = Math.round(result.current.index.totalHeight * 0.5)
    result.current.onScrollTop(top, true)
    expectCoversViewport(result, top)
  })

  it('keeps the visible range mounted for a pinned reveal across many 20px rows', () => {
    const index = new TranscriptHeightIndex()
    const keys = Array.from({ length: 200 }, (_, i) => `row-${i}`)
    index.syncKeys(keys, () => 20)
    const top = 1600
    const window = index.computeVisibleRange({
      scrollTop: top,
      viewportHeight,
      followingTail: false,
      overscanScreens: 0.5,
      maxMountedBlocks: 16,
      pinnedIndex: 95,
    })
    expect(index.offsetOf(window.start)).toBeLessThanOrEqual(top)
    expect(index.offsetOf(window.end)).toBeGreaterThanOrEqual(
      Math.min(top + viewportHeight, index.totalHeight),
    )
    expect(window.start).toBeLessThanOrEqual(95)
    expect(window.end).toBeGreaterThan(95)
  })

  describe('late row measurements', () => {
    let sessions = 0
    function renderRows(rowHeight?: number) {
      const fixture = createAttachedViewport()
      const nodes = Array.from({ length: 120 }, (_, i) => makeNode(i + 1, 'user', `row ${i + 1}`, i + 1))
      const entries: RenderEntry[] = nodes.map(node => ({ kind: 'node', key: node.key as NodeKey }))
      const hook = renderDynamicHook(entries, makeFakeNodeStore(nodes), fixture.viewport, false,
        // Measured heights outlive a Session's view; a fresh Session starts from estimates.
        `sess-late-${++sessions}`)
      act(() => { hook.result.current.onViewportResize(viewportHeight, 720) })
      if (rowHeight !== undefined) {
        act(() => { hook.result.current.onBlocksResize(entries.map(entry => ({ flowKey: entry.key, height: rowHeight }))) })
      }
      const scrollTo = (top: number) => {
        fixture.scroller.scrollTop = top
        act(() => { hook.result.current.onScrollTop(top, true) })
      }
      const mounted = () => entries.slice(hook.result.current.window.start, hook.result.current.window.end)
      const rowKeys = (start: number, end: number): Set<string> =>
        new Set(entries.slice(start, end).map((_, offset) => hook.result.current.index.keyAt(start + offset)!))
      return { ...hook, fixture, entries, scrollTo, mounted, rowKeys }
    }

    function nativeAnchoring() {
      vi.stubGlobal('CSS', { supports: () => true })
    }

    it('fills the viewport before paint when mounted rows measure shorter than estimated', () => {
      const { result, scrollTo, mounted, fixture } = renderRows()
      scrollTo(Math.round(result.current.index.totalHeight * 0.5))
      // Outside act: a deferred commit would leave the window uncovered here.
      result.current.onBlocksResize(mounted().map(entry => ({ flowKey: entry.key, height: 12 })))
      expectCoversViewport(result, fixture.scroller.scrollTop)
      cleanup()
      fixture.dispose()
    })

    it('fills the viewport before paint when the real viewport arrives', () => {
      const { result, scrollTo, fixture } = renderRows(20)
      scrollTo(1000)
      const taller = 2000
      result.current.onViewportResize(taller, 720)
      const { window, index } = result.current
      expect(index.offsetOf(window.end)).toBeGreaterThanOrEqual(Math.min(1000 + taller, index.totalHeight))
      cleanup()
      fixture.dispose()
    })

    it('does not repeat the shift native anchoring already applied for a newly mounted row', () => {
      nativeAnchoring()
      const { result, scrollTo, mounted, fixture } = renderRows()
      const top = Math.round(result.current.index.offsetOf(60))
      scrollTo(top)
      act(() => { result.current.onBlocksResize([{ flowKey: mounted()[0]!.key, height: 1500 }]) })
      expect(fixture.scroller.scrollTop).toBe(top)
      cleanup()
      fixture.dispose()
    })

    it('keeps the visible row mounted when the anchoring scroll precedes the measurement', () => {
      nativeAnchoring()
      const { result, scrollTo, mounted, entries, fixture } = renderRows()
      const top = Math.round(result.current.index.offsetOf(60))
      scrollTo(top)
      const first = mounted()[0]!.key
      const estimate = result.current.index.heightOf(result.current.window.start)
      vi.spyOn(fixture.viewport, 'measureVirtualBlocks').mockImplementation(keys =>
        [...keys].filter(key => key === first).map(flowKey => ({ flowKey, height: 6000 })))
      const visible = entries[60]!.key
      const anchoredTop = top + 6000 - estimate
      fixture.scroller.scrollTop = anchoredTop
      act(() => { result.current.onScrollTop(anchoredTop, false) })
      expect(mounted().map(entry => entry.key)).toContain(visible)
      expectCoversViewport(result, anchoredTop)
      cleanup()
      fixture.dispose()
    })

    it('only adds rows for a measurement and trims them on the next scroll', () => {
      nativeAnchoring()
      const { result, scrollTo, mounted, fixture } = renderRows()
      const top = Math.round(result.current.index.offsetOf(60))
      scrollTo(top)
      const before = mounted().map(entry => entry.key)
      act(() => { result.current.onBlocksResize([{ flowKey: before[0]!, height: 6000 }]) })
      expect(mounted().map(entry => entry.key)).toEqual(expect.arrayContaining(before))
      scrollTo(result.current.index.offsetOf(100))
      expect(mounted().map(entry => entry.key)).not.toContain(before[0])
      cleanup()
      fixture.dispose()
    })

    it('counts row margins in offsets and gives the first mounted row its missing margin', () => {
      const { result, scrollTo, entries, fixture } = renderRows()
      vi.spyOn(fixture.viewport, 'virtualBlockGaps')
        .mockReturnValue(new Map(entries.slice(1).map(entry => [entry.key, 16])))
      act(() => { result.current.onBlocksResize(entries.map(entry => ({ flowKey: entry.key, height: 100 }))) })
      const { index } = result.current
      expect(index.totalHeight).toBe(100 + 119 * 116)
      scrollTo(index.offsetOf(60))
      const { window } = result.current
      expect(window.start).toBeGreaterThan(0)
      expect(window.topSpacer).toBe(index.offsetOf(window.start) + 16)
      cleanup()
      fixture.dispose()
    })

    it('reports an estimated floor until the rows down to the tail are measured', () => {
      const { result, entries, fixture } = renderRows()
      expect(result.current.floorEstimated()).toBe(true)
      act(() => { result.current.onBlocksResize(entries.map(entry => ({ flowKey: entry.key, height: 100 }))) })
      act(() => { result.current.onScrollTop(result.current.index.totalHeight - viewportHeight, true) })
      expect(result.current.window.end).toBe(entries.length)
      expect(result.current.floorEstimated()).toBe(false)
      cleanup()
      fixture.dispose()
    })

    it('restores the heights a display mode had when the reader returns to it', () => {
      const { result, rerender, entries, fixture } = renderRows(100)
      const measured = result.current.index.totalHeight
      rerender({ entries, followingTail: false, layoutMode: 'verbose:all' })
      act(() => { result.current.onBlocksResize(entries.map(entry => ({ flowKey: entry.key, height: 300 }))) })
      expect(result.current.index.totalHeight).toBe(120 * 300)
      rerender({ entries, followingTail: false, layoutMode: 'standard:all' })
      expect(result.current.index.totalHeight).toBe(measured)
      cleanup()
      fixture.dispose()
    })

    it('takes unmounted rows of a folded Turn out of the layout and puts them back when it opens', () => {
      const { result, rerender, entries, scrollTo, rowKeys, fixture } = renderRows(100)
      scrollTo(8_000)
      expect(result.current.window.start).toBeGreaterThan(20)
      const foldedRows = rowKeys(5, 15)
      const spacer = result.current.window.topSpacer
      rerender({ entries, followingTail: false, foldedRows })
      expect(result.current.window.topSpacer).toBe(spacer - 1_000)
      expect(fixture.scroller.scrollTop).toBe(7_000)
      rerender({ entries, followingTail: false, foldedRows: new Set() })
      expect(result.current.window.topSpacer).toBe(spacer)
      expect(fixture.scroller.scrollTop).toBe(8_000)
      cleanup()
      fixture.dispose()
    })

    it('does not mistake the browser clamping to a shorter floor for native anchoring', () => {
      const { result, rerender, entries, scrollTo, rowKeys, fixture } = renderRows(100)
      scrollTo(11_200)
      const foldedRows = rowKeys(5, 45)
      let top = 11_200
      let reads = 0
      Object.defineProperty(fixture.scroller, 'scrollTop', {
        configurable: true,
        // The second read follows the commit: 4000px left and a new row kept the floor above the right position.
        get: () => { if (++reads === 2) top = 7_600; return top },
        set: (next: number) => { top = next },
      })
      rerender({ entries, followingTail: false, foldedRows })
      expect(top).toBe(7_200)
      cleanup()
      fixture.dispose()
    })

    it('mounts the rows a fold uncovers and leaves the window alone until every fold of it ends', () => {
      const { result, rerender, entries, scrollTo, mounted, rowKeys, fixture } = renderRows(100)
      scrollTo(6_000)
      const idle: Array<() => void> = []
      let folding = true
      vi.spyOn(fixture.viewport, 'folding', 'get').mockImplementation(() => folding)
      vi.spyOn(fixture.viewport, 'onFoldIdle').mockImplementation((listener) => {
        idle.push(listener)
        return () => { idle.splice(idle.indexOf(listener), 1) }
      })
      const before = mounted().map(entry => entry.key)
      const closing = before.slice(0, -2) as string[]
      const { start } = result.current.window
      const folded = rowKeys(start, start + closing.length)
      rerender({ entries, followingTail: false, foldedRows: folded })
      const during = mounted().map(entry => entry.key)
      expect(during).toEqual(expect.arrayContaining(before))
      // The closing rows end at zero height, so the reading line lands on rows above them.
      expect(during.length).toBeGreaterThan(before.length)
      // The boxes shrink on the fold's clock: neither their sizes nor its scrolling may move the window or the scroller.
      const top = fixture.scroller.scrollTop
      act(() => { result.current.onBlocksResize(closing.map(flowKey => ({ flowKey, height: 40 }))) })
      expect(fixture.scroller.scrollTop).toBe(top)
      // Another row folds before the first ones come to rest.
      rerender({ entries, followingTail: false, foldedRows: new Set([...folded, ...rowKeys(0, 1)]) })
      expect(idle).toHaveLength(1)
      expect(mounted().map(entry => entry.key)).toEqual(expect.arrayContaining(before))
      folding = false
      act(() => { idle.splice(0).forEach((listener) => { listener() }) })
      scrollTo(0)
      expect(mounted().map(entry => entry.key)).not.toContain(before.at(-1))
      cleanup()
      fixture.dispose()
    })

    it('leads the window with the nearest row that has height above the visible one', () => {
      const index = new TranscriptHeightIndex()
      index.syncKeys(Array.from({ length: 10 }, (_, i) => `row-${i}`), () => 100)
      for (const hidden of [4, 5]) index.updateHeight(hidden, 0)
      expect(index.leadIndexAt(index.offsetOf(6) + 10)).toBe(3)
      expect(index.leadIndexAt(0)).toBe(0)
    })
  })

  it('disables native scroll anchoring on virtual spacers only', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../src/client/chat/ChatView.module.css'), 'utf8')
    const start = css.indexOf('.virtualSpacer {')
    expect(start).toBeGreaterThanOrEqual(0)
    const rule = css.slice(start, css.indexOf('}', start) + 1)
    expect(rule).toContain('overflow-anchor: none;')
  })
})
