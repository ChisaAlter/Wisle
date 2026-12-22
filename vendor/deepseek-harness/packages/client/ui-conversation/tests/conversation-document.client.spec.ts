// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionEventLikeEntry, SessionEventSource, SessionEventWindow } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import {
  DEFAULT_INACTIVE_DOCUMENT_BUDGET_BYTES, UiConversation,
} from '../src/client/conversation/assembly.ts'
import {
  ConversationDocument, ConversationDocumentPool, estimateEventWindowBytes,
} from '../src/client/conversation/document.ts'
import { ConversationNodeAssembler } from '../src/client/conversation/assembler.ts'
import { ConversationEventRegistry } from '../src/client/conversation/event-registry.ts'
import { ConversationViewRegistry } from '../src/client/conversation/view-registry.ts'

function makeTurnStart(seq: number, turn: number): SessionEventLikeEntry {
  return {
    type: 'event',
    event: {
      type: 'turn/start',
      seq: SessionSeq(seq),
      time: seq * 1000,
      data: { turn },
    },
  } as SessionEventLikeEntry
}

function makeUserMessage(seq: number, text: string): SessionEventLikeEntry {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq: SessionSeq(seq),
      time: seq * 1000,
      surfaceOp: 'append',
      data: {
        role: 'user',
        id: brandString<MessageId>(`u-${seq}`),
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      },
    },
  }
}

function createFakeFeed(initialEntries: readonly SessionEventLikeEntry[] = []): {
  readonly source: SessionEventSource
  append(entries: readonly SessionEventLikeEntry[]): void
  prepend(entries: readonly SessionEventLikeEntry[], hasMore: boolean): void
  replace(entries: readonly SessionEventLikeEntry[], hasMore: boolean): void
} {
  let revision = 0
  let entries = [...initialEntries]
  let hasMore = false
  const store = createSnapshotStore<SessionEventWindow>({
    revision,
    entries,
    hasMore,
    change: { kind: 'replace', entries },
  })
  return {
    source: store,
    append(added) {
      revision += 1
      entries = [...entries, ...added]
      store.set({ revision, entries, hasMore, change: { kind: 'append', entries: added } })
    },
    prepend(older, nextHasMore) {
      revision += 1
      hasMore = nextHasMore
      entries = [...older, ...entries]
      store.set({ revision, entries, hasMore, change: { kind: 'prepend', entries: older } })
    },
    replace(next, nextHasMore) {
      revision += 1
      hasMore = nextHasMore
      entries = [...next]
      store.set({ revision, entries, hasMore, change: { kind: 'replace', entries: next } })
    },
  }
}

describe('ConversationDocument 32 MiB pure-data pool', () => {
  it('defaults the inactive pool budget to 32 MiB', () => {
    expect(DEFAULT_INACTIVE_DOCUMENT_BUDGET_BYTES).toBe(32 * 1024 * 1024)
    const pool = new ConversationDocumentPool()
    expect(pool.stats()).toEqual({
      budgetBytes: 32 * 1024 * 1024,
      inactiveCount: 0,
      inactiveBytes: 0,
      totalEvictions: 0,
    })
  })

  it('retains folded pure-data state across warm switches with zero refolds', async () => {
    const runtime = await SlotTestRuntime.create()
    try {
      const uiConversation = new UiConversation(runtime.ctx, runtime.ctx.sessions)
      const startSpy = vi.fn((_context: unknown, match: { event: { data?: unknown } }) => {
        const content = (match.event.data as { content?: Array<{ text?: string }> } | undefined)?.content
        return content?.[0]?.text ?? ''
      })
      uiConversation.events.register({
        kind: 'test-msg',
        target: 'test-view',
        match: event => event.type === 'user/message' ? { id: String(event.seq), role: 'start' } : null,
        start: startSpy,
        update: context => context.state,
        buildViewNode: context => ({ key: context.key, kind: 'test-msg', id: context.id, target: 'test-view', data: context.state }),
      })
      uiConversation.views.register({
        target: 'test-view',
        create: () => {
          let nodes: Array<{ key: string; data: unknown }> = []
          return {
            empty: [],
            replace({ nodes: next }) {
              nodes = next.map(n => ({ key: n.key, data: n.data }))
              return nodes
            },
            apply({ upserts }) {
              for (const n of upserts) {
                const idx = nodes.findIndex(x => x.key === n.key)
                if (idx >= 0) nodes[idx] = { key: n.key, data: n.data }
                else nodes.push({ key: n.key, data: n.data })
              }
              return nodes
            },
          }
        },
      })

      const sessionId = await runtime.sessions.add({ id: 'warm-1' })
      const keepAlive = runtime.sessions.retain(sessionId, { source: 'recentViews' })
      const active1 = runtime.sessions.retain(sessionId, { source: 'mainView', facets: { conversation: true } })
      await active1.ready

      const binding = runtime.ctx.sessions.binding(sessionId)!
      const source = binding.eventSource as { append?: (entry: unknown) => void }
      source.append?.(makeTurnStart(1, 1))
      source.append?.(makeUserMessage(2, 'hello warm document'))

      const doc = uiConversation.binding(binding)
      doc.activate('test-view')
      const firstView = doc.target('test-view' as never).getSnapshot() as unknown as Array<{ key: string; data: string }>
      expect(firstView).toHaveLength(1)
      expect(firstView[0]?.data).toBe('hello warm document')
      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(uiConversation.documentStats(sessionId)?.foldCount).toBe(1)

      // Leave session: conversation facet drops -> parked in inactive pool, NOT cleared.
      active1.release()
      await runtime.flush()
      expect(uiConversation.poolStats().inactiveCount).toBe(1)
      expect(uiConversation.poolStats().inactiveBytes).toBeGreaterThan(0)
      expect(uiConversation.documentStats(sessionId)?.folded).toBe(true)

      // Warm switch back: same revision & registry -> 0 refolds, exact same view snapshot reused.
      const active2 = runtime.sessions.retain(sessionId, { source: 'mainView', facets: { conversation: true } })
      await active2.ready
      const reusedView = doc.target('test-view' as never).getSnapshot()
      expect(reusedView).toBe(firstView)
      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(uiConversation.documentStats(sessionId)).toMatchObject({
        active: true,
        folded: true,
        foldCount: 1,
        warmHitCount: 1,
      })
      expect(uiConversation.poolStats().inactiveCount).toBe(0)

      active2.release()
      keepAlive.release()
    } finally {
      await runtime.dispose()
    }
  })

  it('applies single-step append/prepend incrementally on reactivation without full refold', async () => {
    const runtime = await SlotTestRuntime.create()
    try {
      const events = new ConversationEventRegistry(runtime.ctx)
      const views = new ConversationViewRegistry(runtime.ctx)
      const startSpy = vi.fn((_context: unknown, match: { event: { seq: number } }) => `seq:${match.event.seq}`)
      events.register({
        kind: 'msg',
        target: 'chat',
        match: event => event.type === 'user/message' ? { id: String(event.seq), role: 'start' } : null,
        start: startSpy,
        update: context => context.state,
        buildViewNode: context => ({ key: context.key, kind: 'msg', id: context.id, target: 'chat', data: context.state }),
      })
      views.register({
        target: 'chat',
        create: () => {
          const map = new Map<string, unknown>()
          return {
            empty: [],
            replace({ nodes: next }) {
              map.clear()
              for (const n of next) map.set(n.key, n.data)
              return [...map.values()]
            },
            apply({ upserts }) {
              for (const n of upserts) map.set(n.key, n.data)
              return [...map.values()]
            },
          }
        },
      })

      const feed = createFakeFeed([makeTurnStart(2, 2), makeUserMessage(3, 'initial')])
      const activeStore = createSnapshotStore(true)
      const pool = new ConversationDocumentPool(32 * 1024 * 1024)
      const doc = new ConversationDocument(
        feed.source,
        new ConversationNodeAssembler(events, views),
        activeStore,
        pool,
        () => 0,
      )
      doc.start()
      doc.activate('chat')
      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(doc.stats().foldCount).toBe(1)

      // Leave session, receive one live append while inactive, then return -> incremental only.
      activeStore.set(false)
      feed.append([makeUserMessage(4, 'arrived while away')])
      activeStore.set(true)
      expect(doc.stats().foldCount).toBe(1)
      expect(doc.stats().incrementalCount).toBe(1)
      expect(doc.stats().warmHitCount).toBe(1)
      expect(startSpy).toHaveBeenCalledTimes(2)
      expect(doc.target('chat').getSnapshot()).toEqual(['seq:3', 'seq:4'])

      // Prepend older page while active -> incremental, 0 full refold.
      feed.prepend([makeTurnStart(0, 1), makeUserMessage(1, 'older')], false)
      expect(doc.stats().foldCount).toBe(1)
      expect(doc.stats().incrementalCount).toBe(2)
      expect(startSpy).toHaveBeenCalledTimes(3)

      doc.dispose()
    } finally {
      await runtime.dispose()
    }
  })

  it('evicts inactive documents in strict LRU order under byte budget while shielding active documents', async () => {
    const runtime = await SlotTestRuntime.create()
    try {
      const events = new ConversationEventRegistry(runtime.ctx)
      const views = new ConversationViewRegistry(runtime.ctx)
      events.register({
        kind: 'msg',
        target: 'chat',
        match: event => event.type === 'user/message' ? { id: String(event.seq), role: 'start' } : null,
        start: () => 'ok',
        update: context => context.state,
        buildViewNode: context => ({ key: context.key, kind: 'msg', id: context.id, target: 'chat', data: context.state }),
      })

      const largePayload = 'x'.repeat(2000)
      const feedA = createFakeFeed([makeUserMessage(1, largePayload)])
      const feedB = createFakeFeed([makeUserMessage(1, largePayload)])
      const feedC = createFakeFeed([makeUserMessage(1, largePayload)])
      const feedActive = createFakeFeed([makeUserMessage(1, 'y'.repeat(10000))])

      const singleBytes = estimateEventWindowBytes(feedA.source.getSnapshot())
      // Budget fits 2 inactive docs (singleBytes * 2.2), so parking a 3rd evicts the oldest LRU doc.
      const pool = new ConversationDocumentPool(Math.floor(singleBytes * 2.2))

      const activeA = createSnapshotStore(true)
      const activeB = createSnapshotStore(true)
      const activeC = createSnapshotStore(true)
      const activePinned = createSnapshotStore(true)

      const docA = new ConversationDocument(feedA.source, new ConversationNodeAssembler(events, views), activeA, pool, () => 0)
      const docB = new ConversationDocument(feedB.source, new ConversationNodeAssembler(events, views), activeB, pool, () => 0)
      const docC = new ConversationDocument(feedC.source, new ConversationNodeAssembler(events, views), activeC, pool, () => 0)
      const docPinned = new ConversationDocument(feedActive.source, new ConversationNodeAssembler(events, views), activePinned, pool, () => 0)

      docA.start()
      docB.start()
      docC.start()
      docPinned.start()

      // Active oversized document is never evicted.
      expect(docPinned.stats().folded).toBe(true)

      // Park A, then B -> both fit inside budget.
      activeA.set(false)
      activeB.set(false)
      expect(pool.stats().inactiveCount).toBe(2)
      expect(docA.stats().folded).toBe(true)
      expect(docB.stats().folded).toBe(true)

      // Touch A (warm hit -> 0 refold) then park A again so B becomes LRU oldest.
      activeA.set(true)
      expect(docA.stats().warmHitCount).toBe(1)
      expect(docA.stats().foldCount).toBe(1)
      activeA.set(false)

      // Park C -> exceeds budget, so B (oldest) must be evicted while A and C survive.
      activeC.set(false)
      expect(docB.stats().folded).toBe(false)
      expect(docB.stats().evictionCount).toBe(1)
      expect(docA.stats().folded).toBe(true)
      expect(docC.stats().folded).toBe(true)
      expect(docPinned.stats().folded).toBe(true)
      expect(pool.stats().inactiveCount).toBe(2)
      expect(pool.stats().totalEvictions).toBe(1)

      // Reactivating evicted docB refolds cleanly once.
      activeB.set(true)
      expect(docB.stats().folded).toBe(true)
      expect(docB.stats().foldCount).toBe(2)

      // Parking oversized docPinned immediately evicts it without exceeding budget.
      activePinned.set(false)
      expect(docPinned.stats().folded).toBe(false)
      expect(pool.stats().inactiveBytes).toBeLessThanOrEqual(pool.budgetBytes)

      docA.dispose()
      docB.dispose()
      docC.dispose()
      docPinned.dispose()
    } finally {
      await runtime.dispose()
    }
  })

  it('defers registry rebuilds for inactive documents until reactivation', async () => {
    const runtime = await SlotTestRuntime.create()
    try {
      const events = new ConversationEventRegistry(runtime.ctx)
      const views = new ConversationViewRegistry(runtime.ctx)
      let version = 0
      const feed = createFakeFeed([makeUserMessage(1, 'hello')])
      const activeStore = createSnapshotStore(true)
      const pool = new ConversationDocumentPool(32 * 1024 * 1024)
      const doc = new ConversationDocument(feed.source, new ConversationNodeAssembler(events, views), activeStore, pool, () => version)
      doc.start()
      expect(doc.stats().foldCount).toBe(1)

      activeStore.set(false)
      version = 1
      doc.rebuildForRegistryChange()
      // Inactive document does NOT rebuild eagerly in the background.
      expect(doc.stats().foldCount).toBe(1)

      // Reactivating notices stale registryVersion and refolds once.
      activeStore.set(true)
      expect(doc.stats().foldCount).toBe(2)

      doc.dispose()
    } finally {
      await runtime.dispose()
    }
  })
})
