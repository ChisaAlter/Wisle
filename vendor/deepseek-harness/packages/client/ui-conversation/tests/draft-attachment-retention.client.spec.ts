// @vitest-environment jsdom
// A draft with attachments holds its Session without the event connection, so leaving every view keeps the same
// composer and its attachments; a removed Session releases them, and a page unload reports what it discarded.
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { FileUploadValue } from '@deepseek-ai/dsh-client-file-upload/client'
import { makeTranslate, RemoteError, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'
import { ComposerModelCatalogRegistry, ComposerModelFactRegistry } from '../src/client/input/model-facts.ts'
import { InputHub } from '../src/client/input/hub.ts'
import { ConversationController } from '../src/client/service.ts'
import { zh } from '../src/client/locales.ts'

const SESSION = 's1'
const UNLOAD_MARK = `dsh.composer-draft-attachments-unloaded.${SESSION}`

function sessionId(): SessionId {
  return brandString<SessionId>(SESSION)
}

function uploadValue(name: string): FileUploadValue {
  return {
    receiptId: brandString<FileUploadValue['receiptId']>(`receipt-${name}`),
    file: { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name, bytes: 3 },
  }
}

interface UploadBehavior {
  uploadFile?: (...input: unknown[]) => Promise<unknown>
}

/** One retained Session with the production Conversation service and its input hub. */
async function bench(prepare?: () => void, readAttachment?: SessionFace['readAttachment']) {
  const runtime = await SlotTestRuntime.create()
  const upload = vi.fn((id: SessionId, ...args: unknown[]) => {
    const behavior = runtime.sessions.behavior(id) as UploadBehavior
    if (behavior.uploadFile === undefined) throw new Error('test file upload has no Session override')
    return behavior.uploadFile(...args)
  })
  runtime.fileUpload.upload = upload
  runtime.fileUpload.uploadImage = vi.fn((_id: SessionId, file: unknown) => Promise.resolve({ ok: true as const, value: {
    receiptId: brandString<FileUploadValue['receiptId']>('receipt-image'),
    image: { attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1, name: (file as File).name },
  } }))
  await runtime.sessions.add({
    id: SESSION,
    session: {
      ...(readAttachment === undefined ? {} : { readAttachment }),
      prompt: vi.fn(() => Promise.resolve({ ok: true as const, value: { accepted: true as const } })),
      updateQueue: vi.fn(() => Promise.resolve({ ok: true as const, value: { accepted: true as const } })),
      cancel: vi.fn(() => Promise.resolve({ ok: true as const, value: { accepted: true as const } })),
      loadOlder: vi.fn(() => Promise.resolve()),
    },
  })
  prepare?.()
  let reference = runtime.sessions.retain(sessionId())
  await reference.ready
  const hub = new InputHub(runtime.ctx, makeTranslate(zh, {}))
  await runtime.ctx.plugin(ConversationController, {
    input: hub,
    blocks: new ComposerBlockRegistry(),
    modelFacts: new ComposerModelFactRegistry(),
    modelCatalog: new ComposerModelCatalogRegistry(),
    maxConcurrentFileUploads: createSnapshotStore(2),
  }).await()
  const root = runtime.ctx.get('conversation') as ConversationController
  const shellNow = () => hub.shellFor(runtime.sessions.binding(SESSION)!)
  const shell = shellNow()
  const behavior = () => runtime.sessions.behavior(SESSION) as UploadBehavior
  /** Release the viewing reference, as leaving every view of the Session does. */
  const switchAway = async (): Promise<void> => {
    reference.release()
    await runtime.flush()
  }
  /** Retain the Session for a view again. */
  const switchBack = async () => {
    reference = runtime.sessions.retain(sessionId())
    await reference.ready
    return shellNow()
  }
  return { runtime, hub, root, shell, upload, behavior, switchAway, switchBack }
}

function draftFile(name = 'notes.txt'): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: 'text/plain' })
}

beforeEach(() => { localStorage.clear() })
afterEach(() => { vi.restoreAllMocks() })

describe('draft attachments across a Session switch', () => {
  it('holds the Session without its connection and keeps the same composer and attachments', async () => {
    const b = await bench()
    const revoked = vi.spyOn(URL, 'revokeObjectURL')
    try {
      b.behavior().uploadFile = vi.fn(() => Promise.resolve({ ok: true, value: uploadValue('notes.txt') }))
      const drafts = b.root.createDrafts(sessionId(), [draftFile(), new File([Uint8Array.of(9)], 'pic.png', { type: 'image/png' })], true)
      expect(b.shell.addAttachments(drafts.map(draft => draft.id))).toBe(true)
      await vi.waitFor(() => {
        for (const draft of drafts) expect(b.root.fileUploads.getSnapshot()[draft.id]?.status).toBe('ready')
      })
      await b.switchAway()
      expect(b.runtime.sessions.retainInfo(sessionId()).getSnapshot()).toEqual({ referenceCount: 1, retainedBy: { draft: 1 } })
      const back = await b.switchBack()
      expect(back).toBe(b.shell)
      expect(back.snapshot.attachmentIds).toEqual(drafts.map(draft => draft.id))
      expect(b.root.resolveDraftAttachments(back.snapshot.attachmentIds)).toEqual(drafts)
      expect(b.upload).toHaveBeenCalledOnce()
      expect(revoked).not.toHaveBeenCalled()
      expect(back.notices.getSnapshot()).toBeNull()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('releases the hold once the draft has no attachments', async () => {
    const b = await bench()
    try {
      const [draft] = b.root.createDrafts(sessionId(), [new File([Uint8Array.of(9)], 'pic.png', { type: 'image/png' })], true)
      if (draft === undefined) throw new Error('draft missing')
      b.shell.addAttachments([draft.id])
      await b.switchAway()
      expect(b.runtime.sessions.binding(SESSION)).toBeDefined()
      b.shell.removeAttachment(draft.id)
      await b.runtime.flush()
      expect(b.runtime.sessions.binding(SESSION)).toBeUndefined()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps an upload running while the Session is switched away', async () => {
    const b = await bench()
    try {
      let finish!: (value: unknown) => void
      b.behavior().uploadFile = vi.fn((...args: unknown[]) => new Promise((resolve) => {
        finish = resolve
        ;(args[2] as AbortSignal).addEventListener('abort', () => { resolve({ ok: false, error: new Error('aborted') }) })
      }))
      const [draft] = b.root.createDrafts(sessionId(), [draftFile('big.bin')], true)
      if (draft === undefined) throw new Error('draft missing')
      b.shell.addAttachments([draft.id])
      await vi.waitFor(() => { expect(b.root.fileUploads.getSnapshot()[draft.id]?.status).toBe('uploading') })
      await b.switchAway()
      finish({ ok: true, value: uploadValue('big.bin') })
      await vi.waitFor(() => { expect(b.root.fileUploads.getSnapshot()[draft.id]?.status).toBe('ready') })
      const back = await b.switchBack()
      expect(back.snapshot.attachmentIds).toEqual([draft.id])
      expect(b.upload).toHaveBeenCalledOnce()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps a failed upload so it can be retried in place after returning', async () => {
    const b = await bench()
    try {
      b.behavior().uploadFile = vi.fn(() => Promise.reject(new Error('network lost')))
      const [draft] = b.root.createDrafts(sessionId(), [draftFile('big.bin')], true)
      if (draft === undefined) throw new Error('draft missing')
      b.shell.addAttachments([draft.id])
      await vi.waitFor(() => { expect(b.root.fileUploads.getSnapshot()[draft.id]?.status).toBe('error') })
      await b.switchAway()
      const back = await b.switchBack()
      expect(back.snapshot.attachmentIds).toEqual([draft.id])
      b.behavior().uploadFile = vi.fn(() => Promise.resolve({ ok: true, value: uploadValue('big.bin') }))
      b.root.retryFileUpload(sessionId(), draft.id)
      await vi.waitFor(() => { expect(b.root.fileUploads.getSnapshot()[draft.id]?.status).toBe('ready') })
    } finally {
      await b.runtime.dispose()
    }
  })
})

describe('removed Sessions', () => {
  it('releases the draft attachments of a Session removed while no view holds it', async () => {
    const b = await bench()
    try {
      b.behavior().uploadFile = vi.fn(() => Promise.resolve({ ok: true, value: uploadValue('notes.txt') }))
      const [draft] = b.root.createDrafts(sessionId(), [draftFile()], true)
      if (draft === undefined) throw new Error('draft missing')
      b.shell.addAttachments([draft.id])
      await b.switchAway()
      await b.runtime.sessions.remove(SESSION)
      await b.runtime.flush()
      expect(b.runtime.sessions.binding(SESSION)).toBeUndefined()
      expect(b.root.resolveDraftAttachments([draft.id])).toEqual([])
    } finally {
      await b.runtime.dispose()
    }
  })

  it('releases the draft attachments when the last view of a removed Session closes', async () => {
    const b = await bench()
    try {
      b.behavior().uploadFile = vi.fn(() => Promise.resolve({ ok: true, value: uploadValue('notes.txt') }))
      const [draft] = b.root.createDrafts(sessionId(), [draftFile()], true)
      if (draft === undefined) throw new Error('draft missing')
      b.shell.addAttachments([draft.id])
      await b.runtime.sessions.remove(SESSION)
      await b.switchAway()
      expect(b.root.resolveDraftAttachments([draft.id])).toEqual([])
    } finally {
      await b.runtime.dispose()
    }
  })
})

describe('desktop restart', () => {
  const key = `wisle.draft-images.v1.${SESSION}`
  const image = {
    attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), mediaType: 'image/png' as const, bytes: 1,
    width: 1, height: 1, name: 'chart.png',
  }
  const saved = JSON.stringify([image])

  beforeEach(() => {
    vi.stubGlobal('dshDesktop', {})
    vi.stubGlobal('shell', {})
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('keeps only a ready Host image reference even without an unload event, including during a message edit', async () => {
    const b = await bench()
    try {
      const drafts = b.root.createDrafts(sessionId(), [new File([Uint8Array.of(9)], 'chart.png', { type: 'image/png' })], true)
      b.shell.addAttachments(drafts.map(draft => draft.id))
      await vi.waitFor(() => { expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual([image]) })
      const writes = vi.spyOn(Storage.prototype, 'setItem')
      b.shell.setDraft('new note')
      expect(b.shell.beginEdit({ key: 'history:1', label: 'edit', seed: 'old', submit: vi.fn() })).toBe(true)
      await b.switchAway()
      const back = await b.switchBack()
      back.cancelEdit()
      expect(back.snapshot.draft).toBe('new note')
      expect(back.snapshot.attachmentIds).toEqual([drafts[0]!.id])
      expect(writes.mock.calls.filter(([name]) => name === key)).toHaveLength(0)
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([image])
      await b.runtime.sessions.remove(SESSION)
      expect(localStorage.getItem(key)).toBeNull()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('restores the stored bytes once, gates a premature send and does not revive a removed attachment', async () => {
    const wait = Promise.withResolvers<undefined>()
    const read = vi.fn(async () => {
      await wait.promise
      return { ok: true as const, value: { attachment: image, data: Uint8Array.of(9) } }
    })
    const b = await bench(() => { localStorage.setItem(key, saved) }, read)
    try {
      b.shell.setDraft('more details')
      b.shell.submit()
      expect(b.shell.snapshot.phase).toBe('plain')
      expect(b.shell.snapshot.restoringImages).toBe(true)
      await b.switchAway()
      wait.resolve(undefined)
      await vi.waitFor(() => { expect(b.runtime.fileUpload.uploadImage).toHaveBeenCalledOnce() })
      const back = await b.switchBack()
      expect(read).toHaveBeenCalledExactlyOnceWith(image)
      expect(back.snapshot.restoringImages).toBeUndefined()
      expect(back.snapshot.draft).toBe('more details')
      const drafts = b.root.resolveDraftAttachments(back.snapshot.attachmentIds)
      expect(drafts.map(draft => [draft.file.name, draft.file.type, draft.file.size])).toEqual([['chart.png', 'image/png', 1]])
      expect(back.removeAttachment(drafts[0]!.id)).toBe(true)
      expect(localStorage.getItem(key)).toBeNull()
    } finally {
      wait.resolve(undefined)
      await b.runtime.dispose()
    }
  })

  it('keeps the whole selection after a timeout and retries before newly added images without sending', async () => {
    const second = { ...image, name: 'second.png' }
    const selection = JSON.stringify([image, second])
    const read = vi.fn<SessionFace['readAttachment']>()
      .mockResolvedValueOnce({ ok: true, value: { attachment: image, data: Uint8Array.of(9) } })
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))
      .mockImplementation(async attachment => ({ ok: true, value: { attachment, data: Uint8Array.of(9) } }))
    const b = await bench(() => { localStorage.setItem(key, selection) }, read)
    try {
      await vi.waitFor(() => { expect(b.shell.snapshot.imageRestoreError).toEqual({ name: 'second.png', unavailable: false }) })
      expect(localStorage.getItem(key)).toBe(selection)
      expect(b.shell.snapshot.attachmentIds).toEqual([])
      expect(b.runtime.fileUpload.uploadImage).not.toHaveBeenCalled()
      const send = vi.spyOn(b.root, 'sendSession')
      b.shell.setDraft('new text')
      const [extra] = b.root.createDrafts(sessionId(), [new File([Uint8Array.of(9)], 'extra.png', { type: 'image/png' })], true)
      b.shell.addAttachments([extra!.id])
      b.shell.submit()
      await b.switchAway()
      const other = await b.runtime.sessions.add({ id: 'other' })
      const view = b.runtime.sessions.retain(other)
      await view.ready
      const blank = b.hub.shellFor(b.runtime.sessions.binding(other)!)
      expect(blank.snapshot.restoringImages).toBeUndefined()
      expect(blank.snapshot.attachmentIds).toEqual([])
      view.release()
      const back = await b.switchBack()
      expect(back.snapshot.draft).toBe('new text')
      expect(back.snapshot.imageRestoreError?.name).toBe('second.png')
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([image, second, { ...image, name: 'extra.png' }])
      expect(send).not.toHaveBeenCalled()
      expect(read).toHaveBeenCalledTimes(2)
      back.resolveImageRestore('retry')
      back.resolveImageRestore('retry')
      await vi.waitFor(() => { expect(back.snapshot.attachmentIds).toHaveLength(3) })
      expect(read).toHaveBeenCalledTimes(4)
      expect(back.snapshot.imageRestoreError).toBeUndefined()
      expect(back.snapshot.restoringImages).toBeUndefined()
      expect(b.root.resolveDraftAttachments(back.snapshot.attachmentIds).map(d => d.file.name))
        .toEqual(['chart.png', 'second.png', 'extra.png'])
      expect(send).not.toHaveBeenCalled()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('identifies a confirmed missing object and drops it only on request', async () => {
    const read = vi.fn<SessionFace['readAttachment']>().mockResolvedValue({
      ok: false, error: new RemoteError('session/attachment-invalid', 'not found', { reason: 'ATTACHMENT_NOT_FOUND' }),
    })
    const b = await bench(() => { localStorage.setItem(key, saved) }, read)
    try {
      await vi.waitFor(() => { expect(b.shell.snapshot.imageRestoreError?.unavailable).toBe(true) })
      expect(localStorage.getItem(key)).toBe(saved)
      b.shell.setDraft('keep this')
      b.shell.resolveImageRestore('discard')
      b.shell.resolveImageRestore('retry')
      expect(read).toHaveBeenCalledOnce()
      expect(b.shell.snapshot.draft).toBe('keep this')
      expect(b.shell.snapshot.restoringImages).toBeUndefined()
      expect(localStorage.getItem(key)).toBeNull()
      expect(b.runtime.sessions.retainInfo(sessionId()).getSnapshot().retainedBy.draft).toBeUndefined()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps the other images when the user discards a missing one', async () => {
    const missing = { ...image, name: 'gone.png' }
    const read = vi.fn<SessionFace['readAttachment']>().mockImplementation(async attachment => attachment.name === missing.name
      ? { ok: false, error: new RemoteError('session/attachment-invalid', 'not found', { reason: 'ATTACHMENT_NOT_FOUND' }) }
      : { ok: true, value: { attachment, data: Uint8Array.of(9) } })
    const b = await bench(() => { localStorage.setItem(key, JSON.stringify([missing, image])) }, read)
    try {
      await vi.waitFor(() => { expect(b.shell.snapshot.imageRestoreError?.name).toBe('gone.png') })
      b.shell.resolveImageRestore('discard')
      expect(localStorage.getItem(key)).toBe(saved)
      await vi.waitFor(() => { expect(b.shell.snapshot.attachmentIds).toHaveLength(1) })
      expect(b.root.resolveDraftAttachments(b.shell.snapshot.attachmentIds)[0]?.file.name).toBe('chart.png')
      expect(localStorage.getItem(key)).toBe(saved)
    } finally {
      await b.runtime.dispose()
    }
  })

  it('retains a failed selection for a fresh desktop window, and clears it when the Session is removed', async () => {
    const failed = await bench(() => { localStorage.setItem(key, saved) }, async () => {
      throw new Error('offline')
    })
    let pending: string | null
    try {
      await vi.waitFor(() => { expect(failed.shell.snapshot.imageRestoreError?.unavailable).toBe(false) })
      pending = localStorage.getItem(key)
    } finally {
      await failed.runtime.dispose()
    }
    const read = Promise.withResolvers<Awaited<ReturnType<SessionFace['readAttachment']>>>()
    const b = await bench(() => { if (pending) localStorage.setItem(key, pending) }, () => read.promise)
    try {
      expect(b.shell.snapshot.restoringImages).toBe(true)
      await b.runtime.sessions.remove(SESSION)
      read.resolve({ ok: true, value: { attachment: image, data: Uint8Array.of(9) } })
      await b.runtime.flush()
      expect(localStorage.getItem(key)).toBeNull()
      expect(b.runtime.fileUpload.uploadImage).not.toHaveBeenCalled()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('uses a complete same-window reload copy when the Host cannot be reached', async () => {
    const read = vi.fn<SessionFace['readAttachment']>().mockRejectedValue(new Error('offline'))
    const b = await bench(() => {
      const local = new File([Uint8Array.of(9)], 'chart.png', { type: 'image/png' })
      history.replaceState({ wisleReloadDrafts: new Map([[SESSION, [local]]]) }, '')
      localStorage.setItem(UNLOAD_MARK, '1')
      localStorage.setItem(key, saved)
    }, read)
    try {
      expect(b.shell.snapshot.attachmentIds).toHaveLength(1)
      expect(read).not.toHaveBeenCalled()
      expect(b.runtime.fileUpload.uploadImage).toHaveBeenCalledOnce()
      expect(history.state).toBeNull()
    } finally {
      history.replaceState(null, '')
      await b.runtime.dispose()
    }
  })

  it('ignores a stale window copy and preserves the saved reference until a fresh receipt arrives', async () => {
    const read = Promise.withResolvers<Awaited<ReturnType<SessionFace['readAttachment']>>>()
    const b = await bench(() => {
      const stale = new File([Uint8Array.of(1)], 'old.png', { type: 'image/png' })
      history.replaceState({ wisleReloadDrafts: new Map([[SESSION, [stale]]]) }, '')
      localStorage.setItem(UNLOAD_MARK, '1')
      localStorage.setItem(key, saved)
    }, () => read.promise)
    try {
      const receipt = Promise.withResolvers<undefined>()
      const upload = b.runtime.fileUpload.uploadImage
      b.runtime.fileUpload.uploadImage = async (...args) => {
        await receipt.promise
        return upload(...args)
      }
      read.resolve({ ok: true, value: { attachment: image, data: Uint8Array.of(9) } })
      try {
        await vi.waitFor(() => { expect(b.shell.snapshot.attachmentIds).toHaveLength(1) })
        expect(b.root.resolveDraftAttachments(b.shell.snapshot.attachmentIds)[0]?.file.name).toBe('chart.png')
        expect(localStorage.getItem(key)).toBe(saved)
      } finally {
        receipt.resolve(undefined)
      }
      await vi.waitFor(() => { expect(upload).toHaveBeenCalledOnce() })
    } finally {
      history.replaceState(null, '')
      await b.runtime.dispose()
    }
  })

  it('does not restore an unsettled send, and restores the selection after a refusal', async () => {
    const b = await bench()
    try {
      const drafts = b.root.createDrafts(sessionId(), [new File([Uint8Array.of(9)], 'chart.png', { type: 'image/png' })], true)
      b.shell.addAttachments(drafts.map(draft => draft.id))
      await vi.waitFor(() => { expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toEqual([image]) })
      const rejected = vi.spyOn(b.root, 'sendSession').mockResolvedValue({ kind: 'error' })
      b.shell.submit()
      expect(localStorage.getItem(key)).toBeNull()
      await vi.waitFor(() => { expect(b.shell.snapshot.phase).toBe('plain') })
      expect(rejected).toHaveBeenCalledOnce()
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([image])
      rejected.mockResolvedValue({ kind: 'success' })
      b.shell.submit()
      await vi.waitFor(() => { expect(b.shell.snapshot.attachmentIds).toEqual([]) })
      expect(localStorage.getItem(key)).toBeNull()
    } finally {
      await b.runtime.dispose()
    }
  })
})

describe('page unload report', () => {
  it('rehydrates ready desktop images once in their own Session, without retaining a removed image', async () => {
    vi.stubGlobal('dshDesktop', {})
    vi.stubGlobal('shell', {})
    history.replaceState({ route: 'chat' }, '')
    try {
      const first = await bench()
      let marker: string | null
      try {
        const drafts = first.root.createDrafts(sessionId(), [
          new File([Uint8Array.of(9)], 'chart.png', { type: 'image/png' }),
        ], true)
        first.shell.addAttachments(drafts.map(draft => draft.id))
        await vi.waitFor(() => { expect(first.root.fileUploads.getSnapshot()[drafts[0]!.id]?.status).toBe('ready') })
        await first.switchAway()
        window.dispatchEvent(new Event('beforeunload'))
        window.dispatchEvent(new Event('pagehide'))
        marker = localStorage.getItem(UNLOAD_MARK)
        expect(marker).toBe('1')
        const state = history.state as { wisleReloadDrafts: Map<string, readonly File[]> }
        expect(state.wisleReloadDrafts.get(SESSION)).toHaveLength(1)
      } finally {
        await first.runtime.dispose()
      }
      // SlotTestRuntime.dispose clears localStorage, unlike a window reload.
      const second = await bench(() => { if (marker !== null) localStorage.setItem(UNLOAD_MARK, marker) })
      try {
        const ids = second.shell.snapshot.attachmentIds
        expect(second.root.resolveDraftAttachments(ids).map(draft => draft.file.name)).toEqual(['chart.png'])
        expect(second.runtime.fileUpload.uploadImage).toHaveBeenCalledOnce()
        expect(second.shell.notices.getSnapshot()).toBeNull()
        expect(history.state).toEqual({ route: 'chat' })
        expect(localStorage.getItem(UNLOAD_MARK)).toBeNull()
        expect(second.shell.removeAttachment(ids[0]!)).toBe(true)
        window.dispatchEvent(new Event('beforeunload'))
        window.dispatchEvent(new Event('pagehide'))
        expect(history.state).toEqual({ route: 'chat' })
        expect(localStorage.getItem(UNLOAD_MARK)).toBeNull()
      } finally {
        await second.runtime.dispose()
      }
    } finally {
      history.replaceState(null, '')
      vi.unstubAllGlobals()
    }
  })

  it('marks Sessions whose attachments an unload discards, and reports them on the next page', async () => {
    const first = await bench()
    try {
      first.behavior().uploadFile = vi.fn(() => Promise.resolve({ ok: true, value: uploadValue('notes.txt') }))
      const [draft] = first.root.createDrafts(sessionId(), [draftFile()], true)
      if (draft === undefined) throw new Error('draft missing')
      first.shell.addAttachments([draft.id])
      window.dispatchEvent(new Event('pagehide'))
      expect(localStorage.getItem(UNLOAD_MARK)).toBe('1')
    } finally {
      await first.runtime.dispose()
    }
    // A reload starts with an empty registry; the saved mark survives in browser storage.
    const second = await bench(() => { localStorage.setItem(UNLOAD_MARK, '1') })
    try {
      expect(second.shell.notices.getSnapshot()).toMatchObject({ level: 'error', text: zh['attachments.unavailable'] })
      expect(localStorage.getItem(UNLOAD_MARK)).toBeNull()
    } finally {
      await second.runtime.dispose()
    }
  })

  it('drops marks a back-forward restore made stale', async () => {
    const b = await bench()
    try {
      b.behavior().uploadFile = vi.fn(() => Promise.resolve({ ok: true, value: uploadValue('notes.txt') }))
      const [draft] = b.root.createDrafts(sessionId(), [draftFile()], true)
      if (draft === undefined) throw new Error('draft missing')
      b.shell.addAttachments([draft.id])
      window.dispatchEvent(new Event('pagehide'))
      const restore = new Event('pageshow') as PageTransitionEvent
      Object.defineProperty(restore, 'persisted', { value: false })
      window.dispatchEvent(restore)
      expect(localStorage.getItem(UNLOAD_MARK)).toBe('1')
      const cached = new Event('pageshow') as PageTransitionEvent
      Object.defineProperty(cached, 'persisted', { value: true })
      window.dispatchEvent(cached)
      expect(localStorage.getItem(UNLOAD_MARK)).toBeNull()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps working when browser storage refuses the marks', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const b = await bench(() => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    })
    try {
      b.behavior().uploadFile = vi.fn(() => Promise.resolve({ ok: true, value: uploadValue('notes.txt') }))
      const [draft] = b.root.createDrafts(sessionId(), [draftFile()], true)
      if (draft === undefined) throw new Error('draft missing')
      b.shell.addAttachments([draft.id])
      window.dispatchEvent(new Event('pagehide'))
      expect(b.shell.snapshot.attachmentIds).toEqual([draft.id])
      expect(errors).toHaveBeenCalledTimes(2)
    } finally {
      await b.runtime.dispose()
    }
  })
})

describe('submitted attachments', () => {
  it('does not hold or report attachments of an accepted message', async () => {
    const b = await bench()
    try {
      b.behavior().uploadFile = vi.fn(() => Promise.resolve({ ok: true, value: uploadValue('notes.txt') }))
      const [draft] = b.root.createDrafts(sessionId(), [draftFile()], true)
      if (draft === undefined) throw new Error('draft missing')
      b.shell.addAttachments([draft.id])
      await vi.waitFor(() => { expect(b.root.fileUploads.getSnapshot()[draft.id]?.status).toBe('ready') })
      b.shell.setDraft('send with file')
      b.shell.submit('queue', 'click')
      await vi.waitFor(() => { expect(b.shell.snapshot.phase).toBe('plain') })
      await b.runtime.flush()
      // The registry still holds the attachment for the echo; the draft no longer owns it.
      expect(b.root.resolveDraftAttachments([draft.id])).toHaveLength(1)
      expect(b.runtime.sessions.retainInfo(sessionId()).getSnapshot().retainedBy.draft).toBeUndefined()
      window.dispatchEvent(new Event('pagehide'))
      expect(localStorage.getItem(UNLOAD_MARK)).toBeNull()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps a slash line adjudicating with its attachments while the Session is switched away', async () => {
    const adjudicate = vi.fn(() => new Promise<never>(() => undefined))
    const b = await bench()
    try {
      const lexicon = { getSnapshot: () => new Map<'/' | '@', readonly string[]>(), subscribe: () => () => undefined }
      const triggers = { adjudicate, lexicon, track: vi.fn() }
      b.runtime.ctx.provide('inputTriggers', { sessionOf: () => triggers } as never)
      b.behavior().uploadFile = vi.fn(() => Promise.resolve({ ok: true, value: uploadValue('notes.txt') }))
      const [draft] = b.root.createDrafts(sessionId(), [draftFile()], true)
      if (draft === undefined) throw new Error('draft missing')
      b.shell.addAttachments([draft.id])
      b.shell.setDraft('/review this file')
      b.shell.submit('queue', 'enter')
      expect(b.shell.snapshot.phase).toBe('adjudicating')
      expect(adjudicate).toHaveBeenCalledOnce()
      await b.switchAway()
      const back = await b.switchBack()
      expect(back.snapshot.phase).toBe('adjudicating')
      expect(back.snapshot.attachmentIds).toEqual([draft.id])
    } finally {
      await b.runtime.dispose()
    }
  })
})
