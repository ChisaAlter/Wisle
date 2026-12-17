// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { RemoteError, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { UiConversation } from '../src/client/conversation/assembly.ts'
import {
  DEFAULT_MAX_IMAGE_CACHE_ENTRIES, HistoricalImageCache,
} from '../src/client/conversation/historical-images.ts'

describe('HistoricalImageCache', () => {
  it('invalidates a pending image load when its Session binding is released', async () => {
    const read = Promise.withResolvers<Awaited<ReturnType<SessionFace['readAttachment']>>>()
    const runtime = await SlotTestRuntime.create()
    const load = vi.fn(() => read.promise)
    const sessionId = await runtime.sessions.add({
      id: 's1',
      session: { readAttachment: load },
    })
    const reference = runtime.sessions.retain(sessionId)
    await reference.ready
    const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
    const attachment = {
      attachmentId: brandString<AttachmentId>('image-1'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    } as const

    const pending = cache.resolve(sessionId, attachment)
    expect(load).toHaveBeenCalledExactlyOnceWith(attachment)
    reference.release()
    await runtime.flush()
    read.resolve({ ok: true, value: { attachment, data: Uint8Array.of(1) } })

    await expect(pending).rejects.toThrow('ui-conversation image scope was released before loading completed')
    await runtime.dispose()
  })

  it('shows a seeded URL synchronously, replaces it with canonical bytes, and revokes both', async () => {
    const revoked: string[] = []
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:canonical')
    const originalRevoke = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (url: string) => { revoked.push(url) }
    try {
      const read = Promise.withResolvers<Awaited<ReturnType<SessionFace['readAttachment']>>>()
      const runtime = await SlotTestRuntime.create()
      const sessionId = await runtime.sessions.add({ id: 's1', session: { readAttachment: () => read.promise } })
      const reference = runtime.sessions.retain(sessionId)
      await reference.ready
      const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
      const attachment = {
        attachmentId: brandString<AttachmentId>('image-seeded'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
      } as const

      expect(cache.seed(sessionId, attachment, 'blob:seeded')).toBe(true)
      expect(cache.peek(sessionId, attachment)).toBe('blob:seeded')
      expect(cache.seed(sessionId, attachment, 'blob:duplicate')).toBe(false)
      const canonical = cache.resolve(sessionId, attachment)
      read.resolve({ ok: true, value: { attachment, data: Uint8Array.of(9, 1, 2, 9).subarray(1, 3) } })
      await expect(canonical).resolves.toBe('blob:canonical')
      const blob = created.mock.calls[0]?.[0]
      if (!(blob instanceof Blob)) throw new Error('expected the canonical image Blob')
      expect(blob.type).toBe('image/png')
      expect(await blob.bytes()).toEqual(Uint8Array.of(1, 2))
      expect(cache.peek(sessionId, attachment)).toBe('blob:canonical')
      expect(revoked).toContain('blob:seeded')

      reference.release()
      await runtime.flush()
      expect(revoked).toContain('blob:canonical')
      await runtime.dispose()
    } finally {
      created.mockRestore()
      URL.revokeObjectURL = originalRevoke
    }
  })

  it('revokes a seeded preview when canonical bytes cannot be read', async () => {
    const revoked = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
    try {
      const runtime = await SlotTestRuntime.create()
      const sessionId = await runtime.sessions.add({
        id: 's1',
        session: {
          readAttachment: () => Promise.resolve({
            ok: false,
            error: new RemoteError('session/attachment-invalid', 'missing', { reason: 'missing' }),
          } as never),
        },
      })
      const reference = runtime.sessions.retain(sessionId)
      await reference.ready
      const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
      const attachment = {
        attachmentId: brandString<AttachmentId>('image-missing'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
      } as const

      expect(cache.seed(sessionId, attachment, 'blob:seeded')).toBe(true)
      await expect(cache.resolve(sessionId, attachment)).rejects.toThrow('attachment-invalid: missing')
      expect(cache.peek(sessionId, attachment)).toBeUndefined()
      expect(revoked).toHaveBeenCalledWith('blob:seeded')
      reference.release()
      await runtime.dispose()
    } finally {
      revoked.mockRestore()
    }
  })

  it('refuses to seed for an unknown session', async () => {
    const runtime = await SlotTestRuntime.create()
    const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions)
    const attachment = {
      attachmentId: brandString<AttachmentId>('image-unknown'), mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    } as const
    expect(cache.seed('missing' as never, attachment, 'blob:orphan')).toBe(false)
    await runtime.dispose()
  })

  it('evicts the least-recently-used image and revokes its blob URL when maxEntries is exceeded', async () => {
    const revoked: string[] = []
    let seq = 0
    const created = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:img-${++seq}`)
    const originalRevoke = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (url: string) => { revoked.push(url) }
    try {
      const runtime = await SlotTestRuntime.create()
      const sessionId = await runtime.sessions.add({
        id: 's1',
        session: {
          readAttachment: async attachment => ({ ok: true, value: { attachment, data: Uint8Array.of(1, 2) } }),
        },
      })
      const reference = runtime.sessions.retain(sessionId)
      await reference.ready
      const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions, { maxEntries: 2, maxBytes: 1024 })
      const makeRef = (id: string) => ({
        attachmentId: brandString<AttachmentId>(id), mediaType: 'image/png', bytes: 10, width: 1, height: 1,
      } as const)
      const a1 = makeRef('a1')
      const a2 = makeRef('a2')
      const a3 = makeRef('a3')

      const u1 = await cache.resolve(sessionId, a1)
      const u2 = await cache.resolve(sessionId, a2)
      // Touch a1 so a2 becomes the least recently used entry.
      expect(cache.peek(sessionId, a1)).toBe(u1)

      const u3 = await cache.resolve(sessionId, a3)
      expect(cache.stats.entries).toBe(2)
      expect(cache.peek(sessionId, a1)).toBe(u1)
      expect(cache.peek(sessionId, a2)).toBeUndefined()
      expect(cache.peek(sessionId, a3)).toBe(u3)
      expect(revoked).toEqual([u2])

      reference.release()
      await runtime.flush()
      expect(revoked).toContain(u1)
      expect(revoked).toContain(u3)
      await runtime.dispose()
    } finally {
      created.mockRestore()
      URL.revokeObjectURL = originalRevoke
    }
  })

  it('evicts older images when total decoded bytes exceed maxBytes and clears data-URL strings', async () => {
    const revoked: string[] = []
    let seq = 0
    const created = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:hd-${++seq}`)
    const originalRevoke = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (url: string) => { revoked.push(url) }
    try {
      const runtime = await SlotTestRuntime.create()
      const sessionId = await runtime.sessions.add({
        id: 's1',
        session: {
          readAttachment: async attachment => ({
            ok: true,
            value: { attachment, data: new Uint8Array(attachment.bytes) },
          }),
        },
      })
      const reference = runtime.sessions.retain(sessionId)
      await reference.ready
      const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions, { maxEntries: 10, maxBytes: 100 })
      const big1 = { attachmentId: brandString<AttachmentId>('big-1'), mediaType: 'image/png', bytes: 60, width: 100, height: 100 } as const
      const big2 = { attachmentId: brandString<AttachmentId>('big-2'), mediaType: 'image/png', bytes: 60, width: 100, height: 100 } as const

      const u1 = await cache.resolve(sessionId, big1)
      expect(cache.stats).toEqual({ entries: 1, bytes: 60, urls: 1 })
      const u2 = await cache.resolve(sessionId, big2)
      expect(cache.stats).toEqual({ entries: 1, bytes: 60, urls: 1 })
      expect(cache.peek(sessionId, big1)).toBeUndefined()
      expect(cache.peek(sessionId, big2)).toBe(u2)
      expect(revoked).toEqual([u1])

      reference.release()
      await runtime.flush()
      expect(cache.stats).toEqual({ entries: 0, bytes: 0, urls: 0 })
      expect(revoked).toEqual([u1, u2])
      await runtime.dispose()
    } finally {
      created.mockRestore()
      URL.revokeObjectURL = originalRevoke
    }
  })

  it('releases settled image URLs when the conversation facet drops while preserving full message window on resume', async () => {
    const revoked: string[] = []
    let seq = 0
    const created = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:conv-${++seq}`)
    const originalRevoke = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (url: string) => { revoked.push(url) }
    try {
      const runtime = await SlotTestRuntime.create()
      const attachment = {
        attachmentId: brandString<AttachmentId>('msg-img'), mediaType: 'image/png', bytes: 32, width: 10, height: 10,
      } as const
      const sessionId = await runtime.sessions.add({
        id: 's1',
        session: {
          readAttachment: async () => ({ ok: true, value: { attachment, data: new Uint8Array(32) } }),
        },
      })
      const keepAlive = runtime.sessions.retain(sessionId, { source: 'recentViews' })
      const active = runtime.sessions.retain(sessionId, { source: 'mainView', facets: { conversation: true } })
      await active.ready
      const uiConversation = new UiConversation(runtime.ctx, runtime.ctx.sessions)
      uiConversation.events.register({
        kind: 'user-msg',
        target: 'chat',
        match: event => event.type === 'turn/start' ? { id: String(event.seq), role: 'start' } : null,
        start: () => 'ok',
        update: context => context.state,
        buildViewNode: context => ({ key: context.key, kind: 'user-msg', id: context.id, target: 'chat', data: context.state }),
      })
      const binding = runtime.ctx.sessions.binding(sessionId)!
      const source = binding.eventSource as { append?: (entry: unknown) => void }
      source.append?.({ type: 'event', event: { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } } })
      const conversation = uiConversation.binding(binding)
      conversation.activate('chat')

      const url1 = await uiConversation.imageUrl(sessionId, attachment)
      expect(uiConversation.peekImageUrl(sessionId, attachment)).toBe(url1)

      // Releasing the conversation facet drops the fold and revokes settled image URLs immediately.
      active.release()
      await runtime.flush()
      expect(revoked).toContain(url1)
      expect(uiConversation.peekImageUrl(sessionId, attachment)).toBeUndefined()

      // Re-retaining the conversation facet folds all retained messages intact and reloads the image cleanly.
      const resumed = runtime.sessions.retain(sessionId, { source: 'mainView', facets: { conversation: true } })
      await resumed.ready
      expect(conversation.openTurn.getSnapshot()).toBe(1)
      const url2 = await uiConversation.imageUrl(sessionId, attachment)
      expect(url2).not.toBe(url1)

      resumed.release()
      keepAlive.release()
      await runtime.dispose()
    } finally {
      created.mockRestore()
      URL.revokeObjectURL = originalRevoke
    }
  })

  it('shields active retained bindings from LRU eviction above maxEntries and maxBytes while still evicting non-retained sessions', async () => {
    const revoked: string[] = []
    let seq = 0
    const created = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:ret-${++seq}`)
    const originalRevoke = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (url: string) => { revoked.push(url) }
    try {
      const runtime = await SlotTestRuntime.create()
      const activeId = await runtime.sessions.add({
        id: 's-active',
        session: {
          readAttachment: async attachment => ({
            ok: true,
            value: { attachment, data: new Uint8Array(attachment.bytes) },
          }),
        },
      })
      const bgId = await runtime.sessions.add({
        id: 's-bg',
        session: {
          readAttachment: async attachment => ({
            ok: true,
            value: { attachment, data: new Uint8Array(attachment.bytes) },
          }),
        },
      })
      const rActive = runtime.sessions.retain(activeId)
      const rBg = runtime.sessions.retain(bgId)
      await Promise.all([rActive.ready, rBg.ready])

      const cache = new HistoricalImageCache(runtime.ctx, runtime.ctx.sessions, { maxEntries: 2, maxBytes: 100 })
      const activeBinding = runtime.ctx.sessions.binding(activeId)!
      cache.setBindingRetained(activeBinding, true)

      const makeRef = (id: string, bytes: number) => ({
        attachmentId: brandString<AttachmentId>(id), mediaType: 'image/png', bytes, width: 10, height: 10,
      } as const)

      const a1 = makeRef('active-1', 60)
      const a2 = makeRef('active-2', 60)
      const a3 = makeRef('active-3', 60)
      const u1 = await cache.resolve(activeId, a1)
      const u2 = await cache.resolve(activeId, a2)
      const u3 = await cache.resolve(activeId, a3)

      // Active retained session exceeds both maxEntries (2) and maxBytes (100) without revoking mounted blob URLs.
      expect(revoked).toEqual([])
      expect(cache.stats).toEqual({ entries: 3, bytes: 180, urls: 3 })
      expect(cache.peek(activeId, a1)).toBe(u1)
      expect(cache.peek(activeId, a2)).toBe(u2)
      expect(cache.peek(activeId, a3)).toBe(u3)

      // Non-retained session entries remain subject to LRU eviction while active URLs stay protected.
      const b1 = makeRef('bg-1', 60)
      const b2 = makeRef('bg-2', 60)
      const bu1 = await cache.resolve(bgId, b1)
      const bu2 = await cache.resolve(bgId, b2)
      expect(revoked).toEqual([bu1])
      expect(cache.peek(bgId, b1)).toBeUndefined()
      expect(cache.peek(bgId, b2)).toBe(bu2)
      expect(cache.peek(activeId, a1)).toBe(u1)

      // Dropping retained status immediately evicts older active entries in LRU order down to configured bounds
      // (`u1` stays cached because `peek(a1)` above refreshed it to the MRU tail).
      cache.setBindingRetained(activeBinding, false)
      expect(cache.stats.entries).toBeLessThanOrEqual(2)
      expect(cache.stats.bytes).toBeLessThanOrEqual(100)
      expect(revoked).toContain(u2)
      expect(revoked).toContain(u3)
      expect(cache.peek(activeId, a1)).toBe(u1)

      rActive.release()
      rBg.release()
      await runtime.flush()
      expect(revoked).toContain(u1)
      await runtime.dispose()
    } finally {
      created.mockRestore()
      URL.revokeObjectURL = originalRevoke
    }
  })

  it('keeps >DEFAULT_MAX_IMAGE_CACHE_ENTRIES active images alive in retained UiConversation and revokes all on deactivation', async () => {
    const revoked: string[] = []
    let seq = 0
    const created = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:long-${++seq}`)
    const originalRevoke = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = (url: string) => { revoked.push(url) }
    try {
      const runtime = await SlotTestRuntime.create()
      const totalImages = DEFAULT_MAX_IMAGE_CACHE_ENTRIES + 4
      const sessionId = await runtime.sessions.add({
        id: 's-long',
        session: {
          readAttachment: async attachment => ({ ok: true, value: { attachment, data: Uint8Array.of(1, 2) } }),
        },
      })
      const keepAlive = runtime.sessions.retain(sessionId, { source: 'recentViews' })
      const active = runtime.sessions.retain(sessionId, { source: 'mainView', facets: { conversation: true } })
      await active.ready
      const uiConversation = new UiConversation(runtime.ctx, runtime.ctx.sessions)
      const binding = runtime.ctx.sessions.binding(sessionId)!
      uiConversation.binding(binding)

      const refs = Array.from({ length: totalImages }, (_, idx) => ({
        attachmentId: brandString<AttachmentId>(`long-img-${idx}`),
        mediaType: 'image/png' as const,
        bytes: 8,
        width: 10,
        height: 10,
      }))
      const urls = await Promise.all(refs.map(ref => uiConversation.imageUrl(sessionId, ref)))
      expect(revoked).toEqual([])
      expect(uiConversation.peekImageUrl(sessionId, refs[0]!)).toBe(urls[0])
      expect(uiConversation.peekImageUrl(sessionId, refs[totalImages - 1]!)).toBe(urls[totalImages - 1])

      // Switching away / dropping conversation facet unretains and immediately revokes all settled URLs.
      active.release()
      await runtime.flush()
      expect(revoked).toHaveLength(totalImages)
      expect(uiConversation.peekImageUrl(sessionId, refs[0]!)).toBeUndefined()

      keepAlive.release()
      await runtime.dispose()
    } finally {
      created.mockRestore()
      URL.revokeObjectURL = originalRevoke
    }
  })
})
