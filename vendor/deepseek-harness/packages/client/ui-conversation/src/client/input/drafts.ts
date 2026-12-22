/**
 * Single-writer Drafts transaction contract and implementation (ADR-02 / 4.11).
 * Eliminates any plugin need to touch Composer DOM directly: every external
 * draft mutation or cross-session draft move flows through this domain seam.
 */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DraftSnapshot } from '../contract/draft-editor.ts'
import type { DraftAttachmentId } from '../contract/input.ts'
import type { InputHub } from './hub.ts'

/** Typed mutations accepted by the single-writer Drafts service. */
export type DraftCommand =
  | { readonly kind: 'replace'; readonly text: string }
  | { readonly kind: 'append'; readonly text: string }
  | { readonly kind: 'prefill-if-empty'; readonly text: string }
  | { readonly kind: 'clear' }
  | { readonly kind: 'add-attachments'; readonly ids: readonly DraftAttachmentId[] }
  | { readonly kind: 'cancel-edit' }

/** Merge policy when moving a draft from one session to another. */
export type DraftMergePolicy = 'replace' | 'keep' | 'append'

/** Outcome of a Drafts command or transfer transaction. */
export type DraftResult = 'applied' | 'preserved' | 'blocked' | 'unavailable'

/** Single-writer domain contract for per-session composer drafts. */
export interface Drafts {
  /** Observe a retained session's semantic draft snapshot. */
  observe(sessionId: SessionId): ObservableSnapshot<DraftSnapshot>
  /** Apply one atomic command to a retained session's draft. */
  apply(sessionId: SessionId, command: DraftCommand): DraftResult
  /** Atomically move draft text and staged attachments from one session to another. */
  move(from: SessionId, to: SessionId, policy?: DraftMergePolicy): DraftResult
}

const EMPTY_DRAFT_SNAPSHOT: DraftSnapshot = Object.freeze({ text: '', references: [] })

const ABSENT_DRAFT_OBSERVABLE: ObservableSnapshot<DraftSnapshot> = {
  getSnapshot: () => EMPTY_DRAFT_SNAPSHOT,
  subscribe: () => () => {},
}

/** Callback invoked when draft attachments are rebound onto a destination session. */
export type RebindDraftFiles = (
  sessionId: SessionId,
  ids: readonly DraftAttachmentId[],
  uploadImages: boolean,
) => void

/**
 * Default Drafts implementation backed by InputHub's per-session shells.
 * Preserves atomic single-writer semantics whether the target session is
 * currently mounted on a resident surface or detached in the background.
 */
export class ConversationDrafts implements Drafts {
  constructor(
    private readonly sessions: ISessions,
    private readonly inputHub: InputHub,
    private readonly rebindDraftFiles: RebindDraftFiles,
  ) {}

  observe(sessionId: SessionId): ObservableSnapshot<DraftSnapshot> {
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return ABSENT_DRAFT_OBSERVABLE
    const shell = this.inputHub.shellFor(binding)
    return {
      getSnapshot: () => shell.draftSnapshot,
      subscribe: (listener) => {
        let prev = shell.draftSnapshot
        return shell.state.subscribe(() => {
          const next = shell.draftSnapshot
          if (next === prev) return
          prev = next
          listener()
        })
      },
    }
  }

  apply(sessionId: SessionId, command: DraftCommand): DraftResult {
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return 'unavailable'
    const shell = this.inputHub.shellFor(binding)
    const { phase, restoringImages } = shell.snapshot
    const locked = restoringImages === true || (phase !== 'plain' && phase !== 'claimed')

    switch (command.kind) {
      case 'replace':
        if (locked) return 'blocked'
        shell.setDraft(command.text)
        return 'applied'
      case 'clear':
        if (locked) return 'blocked'
        shell.setDraft('')
        return 'applied'
      case 'append': {
        if (locked) return 'blocked'
        const outcome = shell.requestDraftInitialization({
          prompt: command.text,
          whenDraftExists: 'append',
        })
        return outcome
      }
      case 'prefill-if-empty': {
        if (locked) return 'blocked'
        const outcome = shell.requestDraftInitialization({
          prompt: command.text,
          whenDraftExists: 'keep',
        })
        return outcome
      }
      case 'add-attachments': {
        if (locked) return 'blocked'
        return shell.addAttachments(command.ids) ? 'applied' : 'blocked'
      }
      case 'cancel-edit': {
        if (locked) return 'blocked'
        if (shell.snapshot.edit === undefined) return 'preserved'
        shell.cancelEdit()
        return 'applied'
      }
    }
  }

  move(fromId: SessionId, toId: SessionId, policy: DraftMergePolicy = 'replace'): DraftResult {
    if (fromId === toId) return 'preserved'
    const fromBinding = this.sessions.binding(fromId)
    const toBinding = this.sessions.binding(toId)
    if (fromBinding === undefined || toBinding === undefined) return 'unavailable'

    const from = this.inputHub.shellFor(fromBinding)
    // A draft with a submission in flight stays with the Session that is admitting it.
    if (from.snapshot.restoringImages || (from.snapshot.phase !== 'plain' && from.snapshot.phase !== 'claimed')) {
      return 'blocked'
    }
    const next = this.inputHub.shellFor(toBinding)
    if (next.snapshot.restoringImages || (next.snapshot.phase !== 'plain' && next.snapshot.phase !== 'claimed')) {
      return 'blocked'
    }

    const draft = from.draftSnapshot
    const attachmentIds = from.snapshot.attachmentIds
    const hasDestinationDraft = next.snapshot.draft !== '' || next.snapshot.attachmentIds.length > 0
    if (policy === 'keep' && hasDestinationDraft) return 'preserved'

    if (attachmentIds.length > 0 && !next.addAttachments(attachmentIds)) {
      return 'blocked'
    }

    // The same rule as intake: only an ordinary Session stages image uploads.
    const ordinary = toBinding.session.getSnapshot().subagent === null
    if (attachmentIds.length > 0) {
      this.rebindDraftFiles(toId, attachmentIds, ordinary)
    }

    if (draft.text !== '' || draft.references.length > 0 || (draft.quotes?.length ?? 0) > 0) {
      if (policy === 'append' && next.snapshot.draft !== '') {
        next.requestDraftInitialization({ prompt: draft.text, whenDraftExists: 'append' })
      } else {
        next.setDraft(draft)
      }
      from.setDraft('')
    }

    if (attachmentIds.length > 0) {
      for (const id of attachmentIds) from.removeAttachment(id)
    }
    return 'applied'
  }
}
