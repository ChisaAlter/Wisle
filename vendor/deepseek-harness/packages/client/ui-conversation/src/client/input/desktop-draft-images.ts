/** Desktop can close its WebContents without a pagehide. Keep only Host references, never File bytes or receipts. */
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DraftAttachmentId } from '../contract/input.ts'
import type { DraftFileUploads } from '../contract/slots.ts'
import { isImageMediaType } from '../service.ts'

function isStoredImage(value: unknown): value is ImageAttachmentRef {
  if (!value || typeof value !== 'object') return false
  const ref = value as Partial<ImageAttachmentRef>
  return typeof ref.attachmentId === 'string' && typeof ref.mediaType === 'string' && isImageMediaType(ref.mediaType)
    && [ref.bytes, ref.width, ref.height].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
    && (ref.name === undefined || typeof ref.name === 'string')
}

/** One ordinary Session under the same desktop profile and origin as its text draft. */
export class DesktopDraftImages {
  private readonly key: string
  private stored: string | null = null
  private readonly restored = new Map<DraftAttachmentId, ImageAttachmentRef>()
  private pending: readonly ImageAttachmentRef[] = []

  constructor(id: SessionId) {
    this.key = `wisle.draft-images.v1.${id}`
  }

  /** An empty list is a loss notice, not permission to send a partial draft. */
  read(): readonly ImageAttachmentRef[] | undefined {
    try {
      this.stored = localStorage.getItem(this.key)
      if (this.stored === null) return undefined
      const refs: unknown = JSON.parse(this.stored)
      if (Array.isArray(refs) && refs.every(isStoredImage)) {
        this.pending = refs
        return refs
      }
    } catch {
      if (this.stored === null) return undefined
    }
    return []
  }

  /** Reject a stale history copy when the saved selection has since changed. */
  matches(files: readonly File[]): boolean {
    if (!this.pending.length) return true
    return files.length === this.pending.length && this.pending.every((ref, i) => {
      const file = files[i]!
      return file.name === (ref.name ?? '') && file.size === ref.bytes && file.type === ref.mediaType
    })
  }

  /** Keep original references until the fresh upload receipts arrive. */
  attach(ids: readonly DraftAttachmentId[]): void {
    this.pending.forEach((ref, i) => { this.restored.set(ids[i]!, ref) })
    this.pending = []
  }

  discard(index: number): readonly ImageAttachmentRef[] {
    this.pending = this.pending.filter((_, i) => i !== index)
    return this.pending
  }

  clear(): void {
    this.write(null)
  }

  sync(ids: readonly DraftAttachmentId[], uploads: DraftFileUploads): void {
    const refs = [...this.pending]
    for (const id of ids) {
      const upload = uploads[id]
      const ref = upload?.status === 'ready' && 'image' in upload ? upload.image : this.restored.get(id)
      if (!ref) {
        // A mixed or unfinished addition cannot replace a selection still being recovered.
        this.write(JSON.stringify(this.pending))
        return
      }
      refs.push(ref)
    }
    this.write(refs.length ? JSON.stringify(refs) : null)
  }

  private write(next: string | null): void {
    if (next === this.stored) return
    try {
      if (next === null) localStorage.removeItem(this.key)
      else localStorage.setItem(this.key, next)
      this.stored = next
    } catch {
      // A full store must not leave an older, different selection attached to this draft.
      try { localStorage.removeItem(this.key) } catch { /* Storage disabled. */ }
      this.stored = null
    }
  }
}

/** Read the original stored objects through the Session gateway, never a mutable source path. */
export async function readDraftImages(session: SessionFace, refs: readonly ImageAttachmentRef[]): Promise<
  { files: File[] } | { index: number; unavailable: boolean }
> {
  const files: File[] = []
  for (const [index, ref] of refs.entries()) {
    try {
      const result = await session.readAttachment(ref)
      if (!result.ok) {
        const unavailable = result.error.code === 'session/attachment-invalid'
          && ['ATTACHMENT_NOT_FOUND', 'ATTACHMENT_CORRUPT', 'INVALID_ATTACHMENT_REF'].includes(result.error.details.reason)
        return { index, unavailable }
      }
      if (session.getSnapshot().removed) return { index, unavailable: true }
      const { attachment, data } = result.value
      files.push(new File([Uint8Array.from(data)], attachment.name ?? '', { type: attachment.mediaType }))
    } catch {
      return { index, unavailable: false }
    }
  }
  return { files }
}
