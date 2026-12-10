/** Session-scoped durable image URL cache shared by Conversation targets. */
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { bytesToBase64 } from '@deepseek-ai/dsh-util-crypto'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'

/** Default entry cap across all live sessions in {@link HistoricalImageCache}. */
export const DEFAULT_MAX_IMAGE_CACHE_ENTRIES = 64

/** Default decoded byte cap (64 MiB) across all live sessions in {@link HistoricalImageCache}. */
export const DEFAULT_MAX_IMAGE_CACHE_BYTES = 64 * 1024 * 1024

/** Optional capacity limits for {@link HistoricalImageCache}. */
export interface HistoricalImageCacheOptions {
  readonly maxEntries?: number
  readonly maxBytes?: number
}

interface ImageUrlEntry {
  readonly binding: SessionBinding
  readonly key: string
  readonly lruKey: string
  current?: string | undefined
  pending: Promise<string>
  bytes: number
  inFlight: boolean
}

/**
 * Estimate retained browser memory for an image URL entry.
 * Inline `data:` URLs allocate UTF-16 characters directly on the JS heap; Blob URLs pin the raw image bytes.
 */
function estimateImageBytes(url: string | undefined, rawBytes: number): number {
  const safeRaw = Number.isFinite(rawBytes) && rawBytes > 0 ? rawBytes : 0
  if (url !== undefined && url.startsWith('data:')) {
    return Math.max(safeRaw, url.length * 2)
  }
  return safeRaw
}

/** Resolve durable Conversation images and release their browser URLs with bounded LRU and Session scope. */
export class HistoricalImageCache {
  private readonly entries = new WeakMapWithValues<SessionBinding, Map<string, ImageUrlEntry>>()
  private readonly scopeDisposers = new WeakMapWithValues<SessionBinding, () => void>()
  private readonly bindingIds = new WeakMap<SessionBinding, number>()
  private retainedBindings = new WeakSet<SessionBinding>()
  private readonly lru = new Map<string, ImageUrlEntry>()
  private readonly urls = new Set<string>()
  private readonly maxEntries: number
  private readonly maxBytes: number
  private nextBindingId = 0
  private totalBytes = 0
  private disposed = false

  /**
   * @param ctx - Owning ui-conversation fiber.
   * @param sessions - Session Controller object layer.
   * @param options - Optional dual LRU bounds (count and bytes).
   */
  constructor(
    ctx: Context,
    private readonly sessions: ISessions,
    options: HistoricalImageCacheOptions = {},
  ) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_IMAGE_CACHE_ENTRIES))
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_IMAGE_CACHE_BYTES))
    ctx.effect(() => () => { this.dispose() }, 'ui-conversation historical image cache')
  }

  /** Current retained LRU entry count and tracked byte footprint (diagnostic/testing). */
  get stats(): { readonly entries: number; readonly bytes: number; readonly urls: number } {
    return { entries: this.lru.size, bytes: this.totalBytes, urls: this.urls.size }
  }

  /**
   * Resolve and cache one stored image URL.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference.
   * @returns browser URL valid until evicted by LRU or the Session binding is released.
   */
  resolve(sessionId: SessionId, attachment: ImageAttachmentRef): Promise<string> {
    if (this.disposed) return Promise.reject(new Error('ui-conversation image cache is disposed'))
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) {
      return Promise.reject(new Error(`ui-conversation: unknown session "${sessionId}"`))
    }
    const entries = this.bindScope(binding)
    const key = attachment.attachmentId
    const cached = entries.get(key)
    if (cached !== undefined) {
      this.touch(cached)
      return cached.pending
    }
    const initialBytes = estimateImageBytes(undefined, attachment.bytes)
    const entry: ImageUrlEntry = {
      binding,
      key,
      lruKey: this.lruKeyFor(binding, key),
      pending: Promise.resolve(''),
      bytes: initialBytes,
      inFlight: true,
    }
    entries.set(key, entry)
    this.lru.set(entry.lruKey, entry)
    this.totalBytes += initialBytes
    this.evictIfNeeded(entry)
    entry.pending = this.loadCanonical(key, entry, attachment)
    return entry.pending
  }

  /**
   * Return an already-displayable URL without starting a read.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference.
   * @returns current preview or canonical URL when cached.
   */
  peek(sessionId: SessionId, attachment: ImageAttachmentRef): string | undefined {
    if (this.disposed) return undefined
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return undefined
    const entry = this.entries.get(binding)?.get(attachment.attachmentId)
    if (entry === undefined || entry.current === undefined) return undefined
    this.touch(entry)
    return entry.current
  }

  /**
   * Adopt a submission preview while fetching the durable admitted bytes.
   * The preview is available synchronously, then replaced and revoked when
   * the canonical attachment read completes.
   * @param sessionId - Session binding that owns the cached URL lifetime.
   * @param attachment - Durable image reference the URL temporarily displays.
   * @param url - browser URL to adopt.
   * @returns whether the cache took URL ownership.
   */
  seed(sessionId: SessionId, attachment: ImageAttachmentRef, url: string): boolean {
    if (this.disposed) return false
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return false
    const entries = this.bindScope(binding)
    const key = attachment.attachmentId
    if (entries.has(key)) return false
    const initialBytes = estimateImageBytes(url, attachment.bytes)
    const entry: ImageUrlEntry = {
      binding,
      key,
      lruKey: this.lruKeyFor(binding, key),
      current: url,
      pending: Promise.resolve(url),
      bytes: initialBytes,
      inFlight: true,
    }
    this.urls.add(url)
    entries.set(key, entry)
    this.lru.set(entry.lruKey, entry)
    this.totalBytes += initialBytes
    this.evictIfNeeded(entry)
    entry.pending = this.loadCanonical(key, entry, attachment).catch((error: unknown) => {
      if (entries.get(key) === entry && entry.current === url) {
        this.deleteEntry(entries, entry)
      }
      throw error
    })
    // Seed begins the durable read before a transcript image necessarily
    // mounts. Keep that legitimate no-consumer path from becoming an
    // unhandled rejection; resolve() still returns the rejecting promise.
    void entry.pending.catch(() => {})
    return true
  }

  /**
   * Mark whether `binding` currently backs an active retained conversation DOM.
   * Entries owned by retained bindings are skipped by global LRU eviction so
   * mounted `<img>` and lightbox viewers never lose their `blob:` URLs mid-session.
   */
  setBindingRetained(binding: SessionBinding, retained: boolean): void {
    if (this.disposed) return
    if (retained) {
      this.retainedBindings.add(binding)
      return
    }
    this.retainedBindings.delete(binding)
    this.evictIfNeeded()
  }

  /**
   * Release settled cached image URLs owned by `binding` when its Conversation
   * facet becomes inactive, freeing Blob URLs and inline strings immediately.
   * In-flight loads remain tracked until settled so awaiting callers still finish cleanly.
   */
  releaseSettledBinding(binding: SessionBinding): void {
    const entries = this.entries.get(binding)
    if (entries === undefined) return
    for (const entry of [...entries.values()]) {
      if (!entry.inFlight) this.deleteEntry(entries, entry)
    }
  }

  /** Release every cached image URL owned by `binding`, revoking Blob URLs immediately. */
  releaseBinding(binding: SessionBinding): void {
    this.retainedBindings.delete(binding)
    const entries = this.entries.get(binding)
    if (entries !== undefined) this.release(binding, entries)
    const dispose = this.scopeDisposers.get(binding)
    if (dispose !== undefined) {
      this.scopeDisposers.delete(binding)
      dispose()
    }
  }

  private loadCanonical(
    key: string,
    entry: ImageUrlEntry,
    attachment: ImageAttachmentRef,
  ): Promise<string> {
    return entry.binding.session.readAttachment(attachment)
      .then((result) => {
        if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
        this.assertLive(key, entry)
        let url: string
        if (typeof URL.createObjectURL !== 'function') {
          url = `data:${result.value.attachment.mediaType};base64,${bytesToBase64(result.value.data)}`
        } else {
          const bytes = Uint8Array.from(result.value.data)
          url = URL.createObjectURL(new Blob([bytes.buffer], { type: result.value.attachment.mediaType }))
        }
        try {
          this.assertLive(key, entry)
        } catch (error: unknown) {
          revokeUrl(url)
          throw error
        }
        this.urls.add(url)
        const previous = entry.current
        entry.current = url
        entry.inFlight = false
        const nextBytes = estimateImageBytes(url, Math.max(result.value.data.byteLength, result.value.attachment.bytes))
        this.updateEntryBytes(entry, nextBytes)
        this.touch(entry)
        if (previous !== undefined && previous !== url) this.releaseUrl(previous)
        this.evictIfNeeded(entry)
        return url
      })
      .catch((error: unknown) => {
        entry.inFlight = false
        const entries = this.entries.get(entry.binding)
        if (entries?.get(key) === entry && entry.current === undefined) {
          this.deleteEntry(entries, entry)
        } else {
          this.evictIfNeeded()
        }
        throw error
      })
  }

  private lruKeyFor(binding: SessionBinding, key: string): string {
    let id = this.bindingIds.get(binding)
    if (id === undefined) {
      id = ++this.nextBindingId
      this.bindingIds.set(binding, id)
    }
    return `${String(id)}:${key}`
  }

  private touch(entry: ImageUrlEntry): void {
    if (!this.lru.has(entry.lruKey)) return
    this.lru.delete(entry.lruKey)
    this.lru.set(entry.lruKey, entry)
  }

  private updateEntryBytes(entry: ImageUrlEntry, nextBytes: number): void {
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes + nextBytes)
    entry.bytes = nextBytes
  }

  private deleteEntry(entries: Map<string, ImageUrlEntry>, entry: ImageUrlEntry): void {
    if (entries.get(entry.key) === entry) entries.delete(entry.key)
    if (this.lru.delete(entry.lruKey)) {
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes)
    }
    entry.bytes = 0
    const url = entry.current
    entry.current = undefined
    if (url !== undefined) this.releaseUrl(url)
  }

  private evictIfNeeded(protectedEntry?: ImageUrlEntry): void {
    if (this.lru.size <= this.maxEntries && this.totalBytes <= this.maxBytes) return
    for (const candidate of this.lru.values()) {
      if (this.lru.size <= this.maxEntries && this.totalBytes <= this.maxBytes) break
      if (
        candidate === protectedEntry
        || candidate.inFlight
        || this.retainedBindings.has(candidate.binding)
      ) {
        continue
      }
      const entries = this.entries.get(candidate.binding)
      if (entries !== undefined) {
        this.deleteEntry(entries, candidate)
      } else {
        this.lru.delete(candidate.lruKey)
        this.totalBytes = Math.max(0, this.totalBytes - candidate.bytes)
        candidate.bytes = 0
        const url = candidate.current
        candidate.current = undefined
        if (url !== undefined) this.releaseUrl(url)
      }
    }
  }

  private assertLive(key: string, entry: ImageUrlEntry): void {
    if (this.disposed) throw new Error('ui-conversation image cache was disposed before loading completed')
    if (this.entries.get(entry.binding)?.get(key) !== entry) {
      throw new Error('ui-conversation image scope was released before loading completed')
    }
  }

  private bindScope(binding: SessionBinding): Map<string, ImageUrlEntry> {
    const existing = this.entries.get(binding)
    if (existing !== undefined) return existing
    const entries = new Map<string, ImageUrlEntry>()
    this.entries.set(binding, entries)
    const dispose = binding.ctx.effect(() => () => {
      this.scopeDisposers.delete(binding)
      this.release(binding, entries)
    }, 'ui-conversation historical image scope')
    const release = (): void => { void dispose() }
    this.scopeDisposers.set(binding, release)
    return entries
  }

  private release(binding: SessionBinding, entries: Map<string, ImageUrlEntry>): void {
    this.retainedBindings.delete(binding)
    if (this.entries.get(binding) === entries) this.entries.delete(binding)
    for (const entry of [...entries.values()]) {
      this.deleteEntry(entries, entry)
    }
    entries.clear()
  }

  private releaseUrl(url: string): void {
    if (!this.urls.delete(url)) return
    revokeUrl(url)
  }

  private dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.retainedBindings = new WeakSet<SessionBinding>()
    for (const dispose of [...this.scopeDisposers.values]) dispose()
    this.scopeDisposers.clear()
    for (const entry of this.lru.values()) {
      entry.current = undefined
      entry.bytes = 0
    }
    this.lru.clear()
    this.totalBytes = 0
    for (const url of this.urls) revokeUrl(url)
    this.urls.clear()
    for (const entries of this.entries.values) entries.clear()
    this.entries.clear()
  }
}

function revokeUrl(url: string): void {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
}
