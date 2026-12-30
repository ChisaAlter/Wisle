/**
 * Session-bound input registry and default-send routing for Conversation.
 * Each retained Session binding owns one shell, its input listeners, and its
 * catalog subscription. Text is available immediately. Stored images load
 * through that Session before the composer can submit.
 */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { PlanProjection } from '@deepseek-ai/dsh-plan-mode/types'
import type { GoalProjection } from '@deepseek-ai/dsh-goal/types'
import type { Context } from '@deepseek-ai/cordis'
import type {
  ISessions, SessionBinding, SessionFace, SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  DraftAttachmentId, DraftAttachmentSerializationResult, DraftInitializationOptions, DraftInitializationResult,
  InputTriggerController, SessionInputResolver, SessionInput, SubmitOutcome,
} from '../contract/input.ts'
import type { ComposerKeyboard } from '../contract/draft-editor.ts'
import type { ComposerAttachment, DraftFileUploads } from '../contract/slots.ts'
import type { ComposerBlocks } from '../contract/composer-blocks.ts'
import type { InputSubmitMode } from '../contract/composer-submission.ts'
import type { PopupDismissFace } from './facade.ts'
import { SessionInputShell } from './facade.ts'
import { DesktopDraftImages, readDraftImages } from './desktop-draft-images.ts'
import { reportMessageSubmission } from './submission-analytics.ts'
import { readConversationDraft } from '../stores.ts'

/** Structural command face for per-session popup resolution. */
interface CommandFace {
  popupFor(actx: Context): PopupDismissFace
}

/** Optional input-trigger service resolved without importing its implementation. */
interface InputTriggerServiceFace {
  /** @param actx - Session scope. @returns that Session's trigger provider. */
  sessionOf(actx: Context): InputTriggerController
}

/** Attachment-send face resolved lazily to keep hub/service construction acyclic. */
interface ConversationAttachmentFace {
  readonly blocks: ComposerBlocks
  readonly fileUploads: ObservableSnapshot<DraftFileUploads>
  resolveDraftAttachments(ids: readonly DraftAttachmentId[]): readonly ComposerAttachment[]
  createDrafts(sessionId: SessionId, files: readonly File[], uploadImages: boolean): readonly ComposerAttachment[]
  sendSession(
    session: SessionFace,
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal?: AbortSignal,
    accept?: () => void,
  ): Promise<SubmitOutcome>
  serializeDraftAttachments(attachmentIds: readonly DraftAttachmentId[]): Promise<DraftAttachmentSerializationResult>
  releaseDraftAttachment(id: DraftAttachmentId): void
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** A Session whose composer draft holds attachments, kept without its event connection. */
    draft: unknown
  }
}

/** Per-Session marker that a page unload discarded the draft's browser-owned attachments. */
const UNLOAD_MARK_PREFIX = 'dsh.composer-draft-attachments-unloaded'

/** Record that an unloading page held draft attachments for these Sessions. */
function writeUnloadMarks(sessionIds: readonly SessionId[]): void {
  try {
    for (const sessionId of sessionIds) localStorage.setItem(`${UNLOAD_MARK_PREFIX}.${sessionId}`, '1')
  } catch (error) {
    console.error('conversation draft attachment unload marks could not be saved; a reload cannot report the loss', error)
  }
}

/** Remove one Session's unload marker. @returns whether the marker was present. */
function takeUnloadMark(sessionId: SessionId): boolean {
  try {
    const key = `${UNLOAD_MARK_PREFIX}.${sessionId}`
    const marked = localStorage.getItem(key) !== null
    localStorage.removeItem(key)
    return marked
  } catch (error) {
    console.error('conversation draft attachment unload mark could not be read', error)
    return false
  }
}

/** The history entry belongs to this window, unlike localStorage. Use its structured
 * clone to carry File handles through a reload, not paths, encoded bytes or receipts. */
const RELOAD_DRAFTS = 'wisleReloadDrafts'

function takeReloadDrafts(): Map<SessionId, readonly File[]> {
  const state = window.history.state as { wisleReloadDrafts?: Map<SessionId, readonly File[]> } | null
  const drafts = state?.wisleReloadDrafts
  if (!(drafts instanceof Map)) return new Map()
  const next = { ...state }
  delete next.wisleReloadDrafts
  window.history.replaceState(Object.keys(next).length ? next : null, '')
  return drafts
}

/** Session-addressed input facade registry (SessionInputResolver face + composer-layer extras). */
export class InputHub implements SessionInputResolver {
  private readonly shells = new WeakMap<SessionBinding, SessionInputShell>()
  private readonly desktop = 'dshDesktop' in window && 'shell' in window
  private readonly reloadDrafts: Map<SessionId, readonly File[]>

  /**
   * @param ctx - client root context (services resolved lazily per call — boot order stays free).
   * @param t - conversation-namespace translate thunk (reads the active locale at call time).
   */
  constructor(
    private readonly rootCtx: Context,
    private readonly t: TranslateNS<'conversation'>,
  ) {
    const desktop = this.desktop
    this.reloadDrafts = desktop ? takeReloadDrafts() : new Map<SessionId, readonly File[]>()
    rootCtx.effect(() => {
      // Chromium snapshots the history entry before pagehide. Only clone at
      // unload, never on input, stream ticks or tab switches.
      const onUnload = (): void => { this.saveReloadDrafts() }
      if (desktop) window.addEventListener('beforeunload', onUnload)
      const onHide = (): void => { writeUnloadMarks(this.draftHeldSessions()) }
      // A back-forward cache restore keeps the drafts, so the marks just written are stale.
      const onShow = (event: PageTransitionEvent): void => {
        if (!event.persisted) return
        if (desktop) takeReloadDrafts()
        for (const sessionId of this.draftHeldSessions()) takeUnloadMark(sessionId)
      }
      window.addEventListener('pagehide', onHide)
      window.addEventListener('pageshow', onShow)
      return () => {
        if (desktop) window.removeEventListener('beforeunload', onUnload)
        window.removeEventListener('pagehide', onHide)
        window.removeEventListener('pageshow', onShow)
      }
    }, 'conversation.input: draft attachment unload marks')
  }

  /**
   * Resolve the facade for one session-scope ctx (SessionInputResolver face).
   * @param actx - session-scope context.
   * @returns the resident per-session facade.
   */
  for(actx: Context): SessionInput {
    const sessions = this.sessions()
    const session = sessions.sessionOf(actx)
    const binding = session === undefined ? undefined : sessions.binding(session.sessionId)
    if (binding === undefined || binding.session !== session) {
      throw new Error('conversation.input.for requires a retained Session scope')
    }
    return this.shellFor(binding)
  }

  requestDraftInitialization(binding: SessionBinding, options: DraftInitializationOptions): DraftInitializationResult {
    if (this.sessions().binding(binding.sessionId) !== binding) {
      throw new Error('conversation.input.requestDraftInitialization requires a retained Session binding')
    }
    return this.shellFor(binding).requestDraftInitialization(options)
  }

  /**
   * Resolve the resident shell for an already-retained, addressable Session binding.
   * @param binding - session assembly handle.
   * @returns the shell. Desktop image reads hold submission until upload validation takes over.
   */
  shellFor(binding: SessionBinding): SessionInputShell {
    const existing = this.shells.get(binding)
    if (existing !== undefined) return existing
    const { session, ctx: actx } = binding
    const shell = new SessionInputShell({
      actx,
      submissionState: () => {
        const state = session.getSnapshot()
        const model = session.projections.faceOf('modelSelection').getSnapshot() as ModelSelectionProjection | undefined
        const plan = session.projections.faceOf('plan').getSnapshot() as PlanProjection | undefined
        const goal = session.projections.faceOf('goal').getSnapshot() as GoalProjection | null | undefined
        const agentPreset = session.projections.faceOf('agentPreset').getSnapshot()
        const selection = model?.next ?? model?.lastUsed
        return Object.freeze({
          ...state.blank ? {} : { sessionId: state.sessionId },
          ...selection == null ? {} : { model: Object.freeze({
            provider: selection.provider, name: selection.model,
            ...selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort },
          }) },
          runMode: plan?.active ? 'plan' : goal?.goal.phase === 'active' ? 'goal' : 'default',
          running: state.running,
          newSession: state.blank,
          ...typeof agentPreset === 'string' ? { agentPreset } : {},
        })
      },
      messageSubmitted: (submission) => { reportMessageSubmission(this.rootCtx, submission) },
      inputTriggers: () => this.controller(actx),
      popup: () => this.popup(actx),
      inbox: session.projections.faceOf('inbox') as ObservableSnapshot<InboxState | undefined>,
      events: binding.eventSource,
      defaultSink: (text, attachmentIds, mode, signal, accept) => this.sink(session, text, attachmentIds, mode, signal, accept),
      quoteRemoveLabel: () => this.t('quote.remove'),
      session: () => session.getSnapshot(),
      composerBlock: () => this.conversation().blocks.storeFor(session.sessionId).getSnapshot(),
      steerQueue: () => { void this.steerQueue(session, shell) },
      commandAttachments: {
        serialize: async (ids) => {
          const result = await this.conversation().serializeDraftAttachments(ids)
          return result.attachments
        },
        // Asymmetric with serialize on purpose: release settles AFTER the
        // submit RPC, where session teardown may already have unloaded the
        // conversation service (the same tolerance as the scope disposer
        // above); leaked preview URLs then die with the document.
        release: (ids) => {
          const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
          for (const attachmentId of ids) conversation?.releaseDraftAttachment(attachmentId)
        },
        unsupportedNotice: token => this.t('command.attachmentsUnsupported', {
          command: token.trim().replace(/^\//u, ''),
        }),
      },
    })
    this.shells.set(binding, shell)
    // The one teardown axis: listeners, shell, and map entries all ride the
    // scope fiber (nothing here outlives the scope).
    actx.effect(() => {
      const offs = [
        actx.on('slash/input-begin-command', req =>
          shell.beginCommand(req.claim, req.span) ? true : undefined),
        actx.on('slash/input-insert-reference', req =>
          shell.insertReference(req.reference, req.span) ? true : undefined),
        actx.on('slash/input-consume-token', req =>
          shell.consumeToken(req.guard) ? true : undefined),
        actx.on('slash/input-insert-text', req =>
          shell.insertText(req.text, req.span, req.continue === true) ? true : undefined),
      ]
      return () => {
        for (const off of offs) off()
        const drafts = shell.dispose()
        this.shells.delete(binding)
        // The draft hold keeps this scope while the draft has attachments, so teardown releases them for good.
        const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
        for (const attachmentId of drafts) conversation?.releaseDraftAttachment(attachmentId)
      }
    }, 'conversation.input: session shell')
    actx.inject(['inputTriggers'], (scope) => {
      scope.effect(() => {
        shell.refreshLexiconSubscription()
        return () => { shell.refreshLexiconSubscription() }
      }, 'conversation.input: reference catalogs')
    })
    shell.setDraft(readConversationDraft(binding.sessionId))
    const files = this.reloadDrafts.get(binding.sessionId)
    this.reloadDrafts.delete(binding.sessionId)
    const marked = takeUnloadMark(binding.sessionId)
    const images = this.desktop && this.sessions().subagentAddress(binding.sessionId) === undefined
      ? new DesktopDraftImages(binding.sessionId) : undefined
    const saved = images?.read()
    const attach = (restored: readonly File[]): void => {
      const drafts = this.conversation().createDrafts(binding.sessionId, restored, true)
      const ids = drafts.map(draft => draft.id)
      images?.attach(ids)
      shell.finishImageRestore(ids)
    }
    const initialSnap = session.getSnapshot()
    const initialTransientOffline = initialSnap.openError?.code === 'target/offline'
      || initialSnap.openError?.code === 'peer/offline'
    if (initialSnap.removed && !initialTransientOffline) {
      images?.clear()
    } else if (initialSnap.removed && initialTransientOffline) {
      // Preserve draft images across transient `target/offline` / `peer/offline` disconnects until target returns.
    } else if (images && marked && files && images.matches(files)) {
      attach(files)
    } else if (images && saved?.length) {
      const restore = async (refs: readonly ImageAttachmentRef[]): Promise<void> => {
        shell.beginImageRestore()
        const result = await readDraftImages(session, refs)
        if (this.shells.get(binding) !== shell || session.getSnapshot().removed) return
        if ('files' in result) return attach(result.files)
        const name = refs[result.index]?.name || this.t('image.label')
        shell.pauseImageRestore({ name, unavailable: result.unavailable }, action => {
          if (action === 'retry') return void restore(refs)
          const remaining = images.discard(result.index)
          if (!remaining.length) return shell.finishImageRestore([])
          images.sync(shell.draftAttachmentIds(), this.conversation().fileUploads.getSnapshot())
          void restore(remaining)
        })
      }
      void restore(saved)
    } else if (marked || saved) {
      shell.notify('error', this.t('attachments.unavailable'))
    }
    actx.effect(() => this.holdDraft(binding, shell, images), 'conversation.input: draft hold')
    return shell
  }

  /**
   * Keep the Session and its editor while a message is in flight or a draft owns
   * attachments. Navigating away can still release the event connection.
   * @returns disposer releasing the hold.
   */
  private holdDraft(binding: SessionBinding, shell: SessionInputShell, images?: DesktopDraftImages): () => void {
    const sessions = this.sessions()
    let reference: SessionReference | undefined
    let stopUploads: (() => void) | undefined
    let previous: readonly DraftAttachmentId[] | undefined
    const release = (): void => {
      stopUploads?.()
      stopUploads = undefined
      const held = reference
      reference = undefined
      held?.release()
    }
    const syncImages = (): void => {
      if (binding.session.getSnapshot().removed) return
      images?.sync(shell.draftAttachmentIds(), this.conversation().fileUploads.getSnapshot())
    }
    const sync = (): void => {
      const snap = binding.session.getSnapshot()
      const removed = snap.removed
      const transientTargetOffline = snap.openError?.code === 'target/offline'
        || snap.openError?.code === 'peer/offline'
      const ids = shell.draftAttachmentIds()
      const needed = (!removed || transientTargetOffline)
        && (shell.hasPendingMessages || shell.snapshot.restoringImages === true
          || ids.length > 0 || shell.snapshot.attachmentIds.length > 0)
      // Text edits and streaming Session updates do not rewrite or re-serialize the selection.
      // Preserve draft images across transient `target/offline` / `peer/offline` disconnects; clear only on durable removal.
      if (removed && !transientTargetOffline) images?.clear()
      else if (!removed && images && previous !== ids) {
        previous = ids
        if (ids.length) syncImages()
        else images.sync([], {})
      }
      if (needed === (reference !== undefined)) return
      if (!needed) {
        release()
        return
      }
      // A stale editor can publish during scope cleanup. Never re-open its Session.
      if (sessions.binding(binding.sessionId)?.session !== binding.session) return
      const target = sessions.subagentAddress(binding.sessionId) ?? binding.sessionId
      reference = sessions.retain(target, { source: 'draft', connection: false })
      if (images) stopUploads = this.conversation().fileUploads.subscribe(syncImages)
    }
    const stops = [shell.state.subscribe(sync), binding.session.subscribe(sync)]
    sync()
    return () => {
      for (const stop of stops) stop()
      release()
    }
  }

  /** Carry only complete ordinary drafts. Never replay a send or retry a refused upload. */
  private saveReloadDrafts(): void {
    const drafts = new Map(this.reloadDrafts)
    const sessions = this.sessions()
    for (const id of this.draftHeldSessions()) {
      const binding = sessions.binding(id)
      if (!binding || sessions.subagentAddress(id) !== undefined) continue
      const shell = this.shells.get(binding)
      if (shell?.snapshot.restoringImages) continue
      const ids = shell?.draftAttachmentIds()
      if (!ids?.length) continue
      const conversation = this.conversation()
      const uploads = conversation.fileUploads.getSnapshot()
      if (!ids.every(key => uploads[key]?.status === 'ready')) continue
      const attachments = conversation.resolveDraftAttachments(ids)
      if (attachments.length === ids.length) drafts.set(id, attachments.map(item => item.file))
    }
    if (!drafts.size) return
    try {
      window.history.replaceState({ ...window.history.state, [RELOAD_DRAFTS]: drafts }, '')
    } catch {
      // The pagehide mark still explains missing attachments on reload.
    }
  }

  /** Sessions a draft reference currently holds. */
  private draftHeldSessions(): SessionId[] {
    const sessions = this.sessions()
    // byId also lists retained subagent Sessions outside the Host list.
    return (Object.keys(sessions.list.getSnapshot().byId) as SessionId[])
      .filter(id => (sessions.retainInfo(id).getSnapshot().retainedBy.draft ?? 0) > 0)
  }

  /**
   * Resident shell by session id (service-face path; the provide channel has
   * normally created it already — this covers direct id-addressed access).
   * @param id - session id.
   * @returns the shell.
   */
  shell(id: SessionId): SessionInputShell {
    const binding = this.sessions().binding(id)
    if (binding === undefined) throw new Error(`conversation.input: session "${id}" resolved no binding`)
    return this.shellFor(binding)
  }

  /**
   * The InputBar-exclusive keyboard command face: the shell
   * satisfies it structurally; package-internal — handed through the
   * composer-bar entry's inject, never across a plugin boundary.
   * @param id - session id.
   * @returns the shell as the keyboard face.
   */
  keyboard(id: SessionId): ComposerKeyboard {
    return this.shell(id)
  }

  /**
   * Submit empty input to retry a failed generation through the ordinary composer. Stale
   * failures, active work, and drafts keep their current input unchanged.
   * @param id - retained ordinary Session identity.
   * @param failureSeq - failed turn/end sequence the displayed button addresses.
   */
  retry(id: SessionId, failureSeq: SessionSeq): void {
    const binding = this.sessions().binding(id)
    if (binding === undefined
      || binding.session.projections.faceOf('conversationContinuation').getSnapshot() !== failureSeq) return
    const session = binding.session.getSnapshot()
    const shell = this.shellFor(binding)
    const input = shell.snapshot
    const inbox = binding.session.projections.faceOf('inbox').getSnapshot() as InboxState | undefined
    if (session.running || session.removed || session.openState !== 'open' || session.subagent !== null
      || session.pendingSubmissions.length > 0 || input.phase !== 'plain'
      || input.draft.trim() !== '' || input.attachmentIds.length > 0
      || (inbox?.['next-turn'].length ?? 0) > 0
      || inbox?.['next-step'].some(message => message.source.kind === 'user')
      || this.conversation().blocks.storeFor(id).getSnapshot() !== undefined) return
    shell.submit('queue', 'click', true)
  }

  /**
   * Query file intake without creating a Session input.
   * @param id - target Session.
   * @returns whether its mounted composer currently accepts files.
   */
  canPickFiles(id: SessionId): boolean {
    const binding = this.sessions().binding(id)
    return binding !== undefined && this.shells.get(binding)?.canPickFiles() === true
  }

  /**
   * Open the target composer's file dialog under its live intake policy.
   * @param id - target Session.
   */
  pickFiles(id: SessionId): void {
    const binding = this.sessions().binding(id)
    if (binding !== undefined) this.shells.get(binding)?.pickFiles()
  }

  /**
   * Resolve the optional slash controller for composer chrome that launches
   * the shared candidate menu without typing a trigger.
   * @param id - session id.
   * @returns the resident controller, or undefined when no trigger provider is installed.
   */
  inputTriggers(id: SessionId): InputTriggerController | undefined {
    const binding = this.sessions().binding(id)
    return binding === undefined ? undefined : this.controller(binding.ctx)
  }

  /**
   * Normal messages get a local echo. An explicit empty retry has no message
   * to display and goes directly to the Session.
   */
  private sink(
    session: SessionFace,
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal: AbortSignal,
    accept: () => void,
  ): Promise<SubmitOutcome> {
    if (text === '' && attachmentIds.length === 0) {
      return session.prompt([], mode, signal).then(result => result.ok ? { kind: 'success' } : { kind: 'error' })
    }
    return this.conversation().sendSession(session, text, attachmentIds, mode, signal, accept)
  }

  /**
   * Submit every still-pending queued message through QueueDock Steer, in FIFO
   * request order — the same operation as the queue dock's per-row button.
   * An Agent stopping before a command (`session/steer-unavailable`) or a row already
   * claimed by the agent (`session/queue-item-not-found`) converges silently, while a
   * genuine failure surfaces as one composer notice. Repeated triggers
   * (e.g. two rapid empty-draft chords) rely on that `session/queue-item-not-found`
   * convergence: the snapshot may still list a row the host already steered,
   * and the duplicate Steer is a silent no-op.
   * @param session - the addressed host session.
   * @param shell - the resident shell (notice outlet).
   */
  private async steerQueue(session: SessionFace, shell: SessionInputShell): Promise<void> {
    const inbox = session.projections.faceOf('inbox').getSnapshot() as InboxState | undefined
    const queued = inbox?.['next-turn'] ?? []
    if (queued.length === 0) return
    for (const item of queued) {
      const result = await session.updateQueue(item.id, { kind: 'steer' })
      if (result.ok) continue
      if (result.error.code === 'session/steer-unavailable' || result.error.code === 'session/queue-item-not-found') return
      shell.notify('error', this.t('queue.steerFailed'))
      return
    }
  }

  private controller(actx: Context): InputTriggerController | undefined {
    if (this.sessions().sessionOf(actx) === undefined) return undefined
    const inputTriggers = this.rootCtx.get('inputTriggers') as InputTriggerServiceFace | undefined
    return inputTriggers?.sessionOf(actx)
  }

  private popup(actx: Context): PopupDismissFace | undefined {
    if (this.sessions().sessionOf(actx) === undefined) return undefined
    const command = this.rootCtx.get('commandUi') as CommandFace | undefined
    return command?.popupFor(actx)
  }

  private sessions(): ISessions {
    const sessions = this.rootCtx.get('sessions')
    if (sessions === undefined) throw new Error('conversation.input: sessions service unavailable')
    return sessions
  }

  private conversation(): ConversationAttachmentFace {
    const conversation = this.rootCtx.get('conversation') as ConversationAttachmentFace | undefined
    if (conversation === undefined) throw new Error('conversation.input: conversation service unavailable')
    return conversation
  }
}
