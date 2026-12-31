/** The default composer body: the 'conversation.composer.bar' slot entry.
 * Machine state arrives through the standard provide channel
 * (useInput + inputActions); the keyboard/DOM command face and stop arrive
 * through this entry's own inject, whose hooks compartment binds
 * useNotices/useLexicon/useComposerBeam/useComposerResize; layout-phase inputs
 * (variant, placeholder, region-slot content) ride the owner props. Session
 * facts (running/removed/promptError) are self-selected via useSession.
 *
 * The text surface is the shell-owned Lexical editor bound here through
 * DraftEditor; chips render as decorator portals, and the
 * keymap registers submit/menu/paste gestures on the editor command layer.
 * The no-session state renders the SAME div inert as the Workspace-picker
 * trigger instead of a parallel tree.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ChangeEvent, CSSProperties, KeyboardEvent, MouseEvent, PointerEvent } from 'react'
import clsx from 'clsx'
import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import { COMMAND_PRIORITY_HIGH, KEY_ESCAPE_COMMAND, KEY_TAB_COMMAND } from 'lexical'
import {
  Button, focusWithoutRing, isBehindModal, IconTriangleRightFillRegular, IconCloseOutline16, IconPlusOutline16,
  IconRefreshOutline14, Toast, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
// Type-only: the `useMobile` standard prop merge.
import type {} from '@deepseek-ai/dsh-client-ui-responsive/client'
// Type-only: the `plan` projection key merge (the TodoDock posture — the
// composer reads a host-computed value; the domain owns the key).
import type {} from '@deepseek-ai/dsh-plan-mode/client'
// Type-only: the `goal` projection key merge (hint disambiguation).
import type {} from '@deepseek-ai/dsh-goal/client'
// The `imageLimits` projection key merge (intake pre-check) arrives with the
// wire types: apiproxy's sessions contract declares it, and client-runtime's
// api-remotes import already places it in every client program.
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ComposerBarProps, inputBarChildren } from '../contract/slots.ts'
import { ComposerBeam } from '../ComposerBeam.tsx'
import { TypingFxLayer } from '../TypingFxLayer.tsx'
import { DraftEditor } from '../input/editor/DraftEditor.tsx'
import { ResidentComposerEditor } from '../input/editor/resident-editor.ts'
import { SessionInputShell } from '../input/facade.ts'
import { NextPromptModel } from '../input/next-prompt-model.ts'
import {
  focusDraftEditor, installDraftFilePicker, installDraftKeyboardDismissal, installDraftKeymap, installDraftWheel,
  keepDraftFocus, revealDraftSelection,
} from '../input/editor/view-binding.ts'
import {
  useDynamicMaybeHook, useDynamicProjection, useOptionalObservable, useResolvedSessionAccess,
  useResolvedSurfaceSessionId, useResolvedSurfaceSources,
} from './surface-session.ts'
import { resolveSubmitMode } from '../input/submission-policy.ts'
import { resolveTypingFxColors } from '../../submission-settings.ts'
import { attachmentErrorText, imageSizeText } from '../image-labels.ts'
import { IMAGE_MEDIA_TYPES, isImageMediaType } from '../service.ts'
import { ContextMeter } from './ContextMeter.tsx'
import { ComposerResizeHandles, useComposerResizeDrag } from './ComposerResizeHandles.tsx'
import css from './InputBar.module.css'

/** File-tree drag payload; kept local so this plugin does not import ui-files. */
const COMPOSER_MENTION_DRAG_TYPE = 'application/x-dshd-composer-mention'

export type InputBarProps = ComposerBarProps<
  | keyof typeof inputBarChildren
  | 'conversation.composer.dock'
  | 'conversation.composer.dock.leading'
>

export const InputBar = memo(function InputBar({
  useSession: legacyUseSession, useSessions, useInput: legacyUseInput, inputActions: legacyInputActions,
  keyboard: legacyKeyboard, addFiles: legacyAddFiles, removeAttachment: legacyRemoveAttachment,
  resolveDraftAttachments: legacyResolveDraftAttachments, retryFileUpload: legacyRetryFileUpload,
  registerFileIntake, toggleCommandMenu: legacyToggleCommandMenu, stop: legacyStop, retry: legacyRetry, t,
  renderSlot, renderSlotChain, useBusyEnter, useFileUploads, useNotices: legacyUseNotices,
  useLexicon: legacyUseLexicon, useMenuLauncher: legacyUseMenuLauncher, useStopShortcut,
  useComposerBeam, useComposerBeamStyle, useComposerResize, useComposerResizeHeight, useComposerResizeWidth,
  useTypingFx, useTypingFxStyle, useNextPrompt, requestNextPrompt: legacyRequestNextPrompt,
  setComposerResizeSize,
  useAccess: legacyUseAccess, useMobile, useDocumentPortal,
  useProjection: legacyUseProjection, sessionId: explicitSessionId, surfaceSession, variant, occurrence,
  disabled: inert = false, blocked,
  workspacePickerOpen = false, onRequestWorkspace,
  openWithDraft, onOpenWorkspacePicker,
  placeholder, accessory, collapsed = false,
}: InputBarProps) {
  const sessionId = useResolvedSurfaceSessionId(
    surfaceSession,
    explicitSessionId,
    occurrence === 'main' && legacyUseSession === undefined && legacyUseInput === undefined,
  )
  const resolvedSources = useResolvedSurfaceSources(surfaceSession, sessionId)
  const sessionFace = resolvedSources?.composerBar

  const useSession = useDynamicMaybeHook(resolvedSources?.session, legacyUseSession)
  const useInput = useDynamicMaybeHook(resolvedSources?.input, legacyUseInput)
  const inputActions = resolvedSources?.inputActions ?? legacyInputActions
  const keyboard = sessionFace?.keyboard ?? legacyKeyboard
  const addFiles = sessionFace?.addFiles ?? legacyAddFiles
  const removeAttachment = sessionFace?.removeAttachment ?? legacyRemoveAttachment
  const resolveDraftAttachments = sessionFace?.resolveDraftAttachments ?? legacyResolveDraftAttachments
  const retryFileUpload = sessionFace?.retryFileUpload ?? legacyRetryFileUpload
  const toggleCommandMenu = sessionFace !== undefined ? sessionFace.toggleCommandMenu : legacyToggleCommandMenu
  const stop = sessionFace?.stop ?? legacyStop
  const retry = sessionFace?.retry ?? legacyRetry
  const requestNextPrompt = sessionFace?.requestNextPrompt ?? legacyRequestNextPrompt
  const useProjection = useDynamicProjection(resolvedSources?.projection, legacyUseProjection)
  const useAccess = useResolvedSessionAccess(resolvedSources?.access, legacyUseAccess)

  // One subscription for all bar controls. The document and caret belong to
  // the editor; typing within the same presentation must not rebuild the dock.
  const input = useInput(s => {
    const claim = (s.phase === 'claimed' || s.phase === 'submitting') && s.claim !== undefined
      && s.draft.startsWith(s.claim.token) ? s.claim : undefined
    const hint = claim?.hint !== undefined && s.draft.slice(claim.token.length).trim() === '' ? claim.hint : null
    const trimmed = s.draft.trimStart()
    return {
      inputPhase: s.phase, edit: s.edit, attachmentIds: s.attachmentIds, restoringImages: s.restoringImages,
      imageRestoreError: s.imageRestoreError, hasQueuedTurns: s.queue.length > 0,
      draftEmpty: s.draft === '', draftBlank: trimmed === '', draftStartsWithSlash: trimmed.startsWith('/'),
      claimActive: claim !== undefined, rawHint: hint, claimCommandName: hint === null ? '' : claim?.name,
    }
  }, shallowEqual)
  const hasInput = input !== undefined
  const {
    inputPhase, edit = null, attachmentIds, restoringImages = false, imageRestoreError, hasQueuedTurns = false,
    draftEmpty = true, draftBlank = true, draftStartsWithSlash = false, claimActive = false,
    rawHint = null, claimCommandName = '',
  } = input ?? {}
  const dynamicNotice = useOptionalObservable(sessionFace?.notices, s => s)
  const legacyNotice = legacyUseNotices(s => s)
  const notice = surfaceSession !== undefined ? (dynamicNotice ?? null) : legacyNotice
  const busyEnter = useBusyEnter(s => s)
  const stopKeys = useStopShortcut(keys => keys)
  const mobile = useMobile()
  const Portal = useDocumentPortal()
  // A page whose access snapshot excludes prompting, stopping, or uploading to this Session is offered
  // no Send, no Stop, or no file intake rather than a disabled control. `useAccess` is undefined only
  // without a Session, where the bar is an inert placeholder with no keyboard, stop, or file intake.
  const promptDenied = useAccess('session/prompt') === false
  const cancelDenied = useAccess('session/cancel') === false
  const uploadDenied = useAccess('fileUploads/upload') === false
  const stopAction = cancelDenied ? undefined : stop
  void legacyUseLexicon // hook seat stays bound by the inject compartment; text-ref decoration rides the shell's editor transforms
  const dynamicCommandMenuOpen = useOptionalObservable(sessionFace?.menuLauncher, source => source === 'command')
  const legacyCommandMenuOpen = legacyUseMenuLauncher(source => source === 'command')
  const commandMenuOpen = surfaceSession !== undefined ? dynamicCommandMenuOpen === true : legacyCommandMenuOpen
  const composerBeam = useComposerBeam(value => value)
  const composerBeamStyle = useComposerBeamStyle(value => value)
  const composerResize = useComposerResize(value => value)
  const composerResizeHeight = useComposerResizeHeight(value => value)
  const composerResizeWidth = useComposerResizeWidth(value => value)
  const typingFx = useTypingFx(value => value)
  const typingFxStyle = useTypingFxStyle(value => value)
  const nextPromptEnabled = useNextPrompt(value => value)
  // Scheme text stop recolors the whole composer input through a CSS var;
  // theme (null) leaves the token fallback untouched.
  const typingFxTextColor = typingFx ? resolveTypingFxColors(typingFxStyle.colors).text : null
  const managed = useSessions(s => sessionId !== undefined && s.byId[sessionId]?.presentation?.composer === 'managed')
  const {
    promptError = null, running = false, open = false, submissionPending = false, awaitingRun = false,
    subagent = null, removed = false, blank = true,
  } = useSession(s => ({
    promptError: s.promptError, running: s.running, open: s.openState === 'open',
    submissionPending: s.pendingSubmissions.length > 0,
    awaitingRun: s.pendingSubmissions.some(echo => echo.placement === 'transcript' && !echo.runEnded),
    subagent: s.subagent, removed: s.removed, blank: s.blank,
  }), shallowEqual) ?? {}
  const retryableFailure = useProjection('conversationContinuation') ?? undefined
  const pendingHumanInput = useProjection('inbox', inbox =>
    inbox?.['next-step'].some(message =>
      typeof message === 'object' && message !== null && 'source' in message
      && typeof message.source === 'object' && message.source !== null && 'kind' in message.source
      && message.source.kind === 'user') ?? false)
  // Plan mode swaps the composer placeholder (the projection is the folded
  // host value; owner-prop placeholders — hero, session-unavailable — win).
  const planActive = useProjection('plan', plan => plan !== undefined && (plan.pending ? !plan.active : plan.active))
  // Absent (undefined: no frame yet) and cleared (null) both mean no goal.
  const hasGoal = useProjection('goal', goal => goal != null)
  // Root-resident composer: one ResidentComposerEditor lives for the surface's
  // entire lifetime and swaps session documents atomically without touching
  // Lexical's contenteditable root binding.
  const [residentEditor] = useState(() => new ResidentComposerEditor())
  useEffect(() => () => { residentEditor.dispose() }, [residentEditor])
  const live = hasInput && keyboard !== undefined && inputActions !== undefined
  const residentDelegate = keyboard instanceof SessionInputShell ? keyboard : undefined
  const editor = residentDelegate !== undefined
    ? residentEditor.editor
    : (keyboard?.editor ?? residentEditor.editor)
  const keyboardRef = useRef(keyboard)
  keyboardRef.current = keyboard
  const attachments = useMemo(
    () => attachmentIds === undefined || resolveDraftAttachments === undefined ? [] : resolveDraftAttachments(attachmentIds),
    [resolveDraftAttachments, attachmentIds],
  )
  const empty = draftBlank && attachments.length === 0
  const uploads = useFileUploads(snapshot => snapshot)
  // Send waits for every picked file and every uploading image: uploading and
  // failed drafts both hold the gate (a failed upload is retried or removed,
  // never silently dropped). An image draft without an upload sends inline.
  const uploadsPending = restoringImages || attachments.some(attachment => attachment.kind === 'file'
    ? uploads[attachment.id]?.status !== 'ready'
    : uploads[attachment.id] !== undefined && uploads[attachment.id]?.status !== 'ready')
  // Transient error banner (machine notices, image-intake rejections, and
  // prompt failures): the seq keys the Toast so an identical repeated message
  // restarts the hold-then-fade cycle instead of reusing the faded one.
  const [toast, setToast] = useState<{ seq: number; text: string; level: 'info' | 'error' } | null>(null)
  const toastSeq = useRef(0)
  const showToast = useCallback((text: string, level: 'info' | 'error' = 'error') => {
    toastSeq.current += 1
    setToast({ seq: toastSeq.current, text, level })
  }, [])
  const dismissToast = useCallback(() => { setToast(null) }, [])
  // The deployment's image-intake limits (absent while no attachment service
  // is composed — the pre-check below then defers entirely to the host).
  const imageLimits = useProjection('imageLimits')
  // Enter while uploads hold the send explains the first failed draft; a Host refusal names its reason.
  const failedUpload = attachments.map(attachment => uploads[attachment.id]).find(upload => upload?.status === 'error')
  const restoreMessage = imageRestoreError && t(imageRestoreError.unavailable ? 'image.unavailable' : 'image.readFailed', {
    name: imageRestoreError.name,
  })
  const uploadsHeldText = restoringImages ? restoreMessage ?? t('image.loading') : failedUpload?.status !== 'error'
    ? t('file.stillUploading')
    : failedUpload.reason === undefined ? t('file.uploadFailed') : attachmentErrorText(t, failedUpload.reason, imageLimits)
  // Remounting a Session announces its unresolved prompt error. Attachment
  // rejections show product copy keyed by the wire reason — whichever domain
  // refused them. Writer contention has localized recovery guidance; other
  // failures retain the diagnostic message and code.
  // Clear transient toasts from a previous session before evaluating the new
  // session's promptError or notice.
  useEffect(() => {
    setToast(null)
  }, [sessionId])
  useEffect(() => {
    if (promptError === null) return
    const { error } = promptError
    if (error.code === 'session/writer-held') {
      showToast(t('error.sessionInUse'))
      return
    }
    showToast(error.code === 'session/attachment-invalid' || error.code === 'subagent/attachment-invalid'
      ? attachmentErrorText(t, error.details.reason, imageLimits)
      : `${error.message} (${error.code})`)
  }, [promptError, showToast, t, imageLimits, sessionId])
  useEffect(() => {
    if (notice !== null) showToast(notice.text, notice.level)
    else setToast(current => current?.level === 'info' ? null : current)
  }, [notice, showToast, sessionId])
  const cardRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const dockShellRef = useRef<HTMLDivElement | null>(null)
  const dockRef = useRef<HTMLDivElement | null>(null)
  const dockLeadingRef = useRef<HTMLDivElement | null>(null)
  const dockTrailingRef = useRef<HTMLDivElement | null>(null)

  // Mirror dock occupancy and composer-expand press state into data attributes
  // so InputBar.module.css uses zero :has() rules.
  useLayoutEffect(() => {
    const dock = dockRef.current
    const card = cardRef.current
    const setFlag = (el: Element | null, attr: string, present: boolean): void => {
      if (el === null) return
      if (present) {
        if (!el.hasAttribute(attr)) el.setAttribute(attr, '')
      } else if (el.hasAttribute(attr)) {
        el.removeAttribute(attr)
      }
    }
    const clusterHasContent = (cluster: HTMLDivElement | null): boolean => {
      if (cluster === null || cluster.hidden) return false
      for (let child = cluster.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (!child.hasAttribute('data-slot')) return true
        if (!child.hasChildNodes()) continue
        if (variant !== 'hero' || Array.from(child.childNodes).some(item =>
          !(item instanceof Element) || !item.hasAttribute('data-slot-item') || item.hasChildNodes(),
        )) return true
      }
      return false
    }
    const syncDock = (): void => {
      const leading = dockLeadingRef.current
      const trailing = dockTrailingRef.current
      const hasLeading = clusterHasContent(leading)
      const hasTrailing = clusterHasContent(trailing)
      setFlag(leading, 'data-has-content', hasLeading)
      setFlag(trailing, 'data-has-content', hasTrailing)
      setFlag(dock, 'data-has-trailing', hasTrailing)
      setFlag(dock, 'data-has-content', hasLeading || hasTrailing)
    }
    const syncExpand = (): void => {
      if (card === null) return
      const rightSlot = card.querySelector('[data-slot="conversation.input.right"]')
      const expanded = rightSlot !== null && rightSlot.querySelector('.cpex-btn[aria-pressed="true"]') !== null
      setFlag(card, 'data-composer-expanded', expanded)
    }
    syncDock()
    syncExpand()
    if (typeof MutationObserver !== 'function') return
    const dockObserver = new MutationObserver(syncDock)
    if (dock !== null) dockObserver.observe(dock, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] })
    const rightSlot = card?.querySelector('[data-slot="conversation.input.right"]') ?? null
    const expandObserver = new MutationObserver(syncExpand)
    if (rightSlot !== null) {
      expandObserver.observe(rightSlot, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-pressed', 'class'] })
    }
    return () => {
      dockObserver.disconnect()
      expandObserver.disconnect()
    }
  }, [managed, variant, hasInput])

  const continuable = subagent?.address.mode === 'continuable'
  const disabled = removed || inert || !live || blocked !== undefined
  const locked = disabled
  // The model seat is the ONE control a block leaves live: every block this
  // contract has is cleared by choosing a model, so locking it too would leave
  // the composer asking for the only thing it prevents. The other reasons to
  // be disabled do lock it — there is no session to choose a model for.
  const modelSeatLocked = removed || inert || !live
  const machineBusy = inputPhase === 'adjudicating' || inputPhase === 'submitting' || inputPhase === 'sending'
  // Only edits and explicit retries keep the submit control busy.
  const sending = inputPhase === 'sending'
  // The no-workspace surface remains the resident DOM node but acts as the
  // existing picker trigger. Message controls stay locked until a Session
  // exists; the trigger itself is read-only rather than disabled so pointer
  // and keyboard users can reach the recovery action.
  const workspaceTrigger = inert && !removed && onRequestWorkspace !== undefined
  const isCollapsed = collapsed && variant === 'composer' && !workspaceTrigger && edit === null && !restoreMessage
  const editorDisabled = removed || (locked && !workspaceTrigger)
  const editable = live && !locked && !machineBusy
  // Bind the active session's draft atomically onto the resident Lexical editor
  // after ComposerContentEditable has bound its root element (0 setRootElement churn).
  useLayoutEffect(() => {
    residentEditor.bind(workspaceTrigger ? undefined : residentDelegate)
  }, [residentEditor, residentDelegate, workspaceTrigger])
  const { onResizePointerDown, onResizePointerMove, onResizePointerUp }
    = useComposerResizeDrag(
      composerResize,
      cardRef,
      scrollRef,
      { height: composerResizeHeight, width: composerResizeWidth },
      setComposerResizeSize,
    )
  // Traveling border beam while a turn is in flight: send, think, and stream.
  const beamLive = !workspaceTrigger && (machineBusy || awaitingRun || running)
  const showBeam = beamLive && composerBeam
  const steeringAvailable = subagent === null || subagent.address.mode === 'continuable'
  const canSteerQueue = !locked && !machineBusy && !restoringImages && !commandMenuOpen && empty && running && steeringAvailable
    && hasQueuedTurns

  useEffect(() => {
    if (attachmentIds === undefined || inputActions === undefined) return
    if (attachments.length !== attachmentIds.length) {
      inputActions.pruneAttachments(attachments.map(attachment => attachment.id))
    }
  }, [attachments, attachmentIds, inputActions])

  // Scroll the draft scrollport the minimum that brings the selection focus
  // into view — the browser's own behavior for typing, performed for the
  // paths where it does not act (programmatic focus with preventScroll, and
  // session switches that land the caret off screen). The live DOM selection
  // is the ruler; no mirror layer exists to consult.
  const revealSelection = (): void => {
    if (!draftEmpty) revealDraftSelection(scrollRef)
  }

  // Automatic desktop focus restores and reveals the draft selection without
  // scrolling the conversation. Skip while collapsed so a collapsed pill never
  // auto-expands on mount or session settle.
  useEffect(() => {
    if (locked || isCollapsed || editor === null) return
    // A delayed session unlock can arrive after a drawer or a search field
    // has taken keyboard focus.
    if (mobile || isBehindModal(cardRef.current)) return
    if (document.activeElement?.matches('[data-dsh-sidebar-search-bar] input, [data-dsh-settings-search]')) return
    focusDraftEditor(editor, revealSelection)
  }, [locked, sessionId, editor, mobile])

  // A read-only phase can move focus to the body. Restore the composer's
  // keyboard position without reopening the mobile keyboard or taking focus
  // from a control the user selected meanwhile.
  const busyPhaseSeen = useRef(false)
  useEffect(() => {
    busyPhaseSeen.current = false
  }, [sessionId])
  useEffect(() => {
    if (machineBusy) {
      busyPhaseSeen.current = true
      return
    }
    if (!busyPhaseSeen.current) return
    busyPhaseSeen.current = false
    if (locked || isCollapsed || isBehindModal(cardRef.current)) return
    if (document.activeElement !== null && document.activeElement !== document.body) return
    if (mobile) {
      if (cardRef.current !== null) focusWithoutRing(cardRef.current, { preventScroll: true })
    } else {
      focusDraftEditor(editor, revealSelection)
    }
  }, [machineBusy])

  // A persisted draft arrives AFTER the unlock effect: DefaultConversationViews
  // adopts it in its own mount effect, and a parent's mount effect runs after
  // its children's. Reveal when the draft becomes non-empty so a restored long
  // draft does not stay at its head with the caret at its end. This effect does
  // not focus: send-clear, failed-send restore, and first-character transitions
  // must not steal focus from another control the user moved to.
  useEffect(() => {
    if (locked || draftEmpty) return
    revealSelection()
  }, [!draftEmpty])

  // Wheel chaining on the draft scrollport, one lifetime (it is never
  // unmounted — the inert state renders the same element disabled). While the
  // capped box can still move in this direction, keep the native scroll; only
  // at its own edge forward the delta to the active conversation scrollport, so
  // a short draft never traps the gesture and a long draft stays scrollable.
  // Hero mounts have no host and keep native wheel scrolling.
  useEffect(() => {
    return installDraftWheel(scrollRef)
  }, [])

  // Intake pre-check: an addition that would break a projected image limit is
  // refused as a whole batch, announced immediately, and never enters the
  // rail. Only the image subset is limit-checked: generic files carry no
  // client-side size or count limit and upload as soon as they are picked.
  // The host enforces the same image limits at submit for callers that bypass
  // this composer.
  const intakeFiles = useCallback((files: readonly File[], directories?: ReadonlySet<File>): void => {
    if (uploadDenied || locked || machineBusy || (subagent !== null && !continuable)
      || addFiles === undefined || (files.length === 0 && (directories?.size ?? 0) === 0)) return
    if (continuable && ((directories?.size ?? 0) > 0 || files.some(file => !isImageMediaType(file.type)))) {
      showToast(t('image.unsupportedType'))
      return
    }
    const rejected = directories === undefined ? [] : [...directories]
    const accepted = directories === undefined ? files : files.filter(file => !directories.has(file))
    // One toast slot: collect every refusal from this batch into a single
    // announcement so a mixed folder + refused-file drop loses neither.
    const notices: string[] = []
    if (rejected.length > 0) {
      const first = rejected[0]
      notices.push(rejected.length === 1 && first !== undefined
        ? t('file.directoryRejected', { name: first.name || t('file.label') })
        : t('file.directoriesRejected', { count: rejected.length }))
    }
    if (accepted.length > 0) {
      const refused = ((): string | null => {
        if (imageLimits !== undefined) {
          const mediaTypes = imageLimits.mediaTypes as readonly string[]
          const images = accepted.filter(file => mediaTypes.includes(file.type))
          const imageAttachments = attachments.filter(attachment => attachment.kind === 'image')
          if (imageAttachments.length + images.length > imageLimits.maxImagesPerMessage) {
            return t('image.tooMany', { count: imageLimits.maxImagesPerMessage })
          }
          if (images.some(file => file.size > imageLimits.maxImageBytes)) {
            return t('image.fileTooLarge', { size: imageSizeText(imageLimits.maxImageBytes) })
          }
          const total = imageAttachments.reduce((sum, attachment) => sum + attachment.file.size, 0)
            + images.reduce((sum, file) => sum + file.size, 0)
          if (total > imageLimits.maxMessageImageBytes) {
            return t('image.totalTooLarge', { size: imageSizeText(imageLimits.maxMessageImageBytes) })
          }
        }
        return addFiles(accepted)
      })()
      if (refused !== null) notices.push(refused)
    }
    if (notices.length > 0) showToast(notices.join('\n'))
  }, [uploadDenied, locked, machineBusy, subagent, continuable, addFiles, attachments, imageLimits, showToast, t])

  const canAcceptDrop = !uploadDenied && (subagent === null || continuable) && !locked && !machineBusy && addFiles !== undefined

  const [nextPromptModel] = useState(() => new NextPromptModel())
  useEffect(() => () => { nextPromptModel.dispose() }, [nextPromptModel])
  const { suggestion: nextPrompt, regenerating: regeneratingNextPrompt } = useSyncExternalStore(
    useCallback((listener: () => void) => nextPromptModel.state.subscribe(listener), [nextPromptModel]),
    () => nextPromptModel.state.getSnapshot(),
    () => nextPromptModel.state.getSnapshot(),
  )
  const canSuggest = nextPromptEnabled && variant === 'composer' && open && !blank
    && !running && !submissionPending && !locked && !machineBusy && !managed && subagent === null
    && draftBlank && !restoringImages && attachments.length === 0 && edit === null && inputPhase === 'plain'

  useEffect(() => {
    nextPromptModel.sync({
      sessionId,
      canSuggest,
      running,
      enabled: nextPromptEnabled,
      request: requestNextPrompt,
    })
  }, [nextPromptModel, sessionId, canSuggest, running, nextPromptEnabled, requestNextPrompt])

  const acceptNextPrompt = useCallback((): boolean => {
    const activeKeyboard = keyboardRef.current
    if (!canSuggest || sessionId === undefined || activeKeyboard === undefined || inputActions === undefined
      || activeKeyboard.snapshot.draft.trim() !== '' || activeKeyboard.snapshot.attachmentIds.length !== 0) {
      return false
    }
    const text = nextPromptModel.accept(sessionId)
    if (text === null) return false
    inputActions.setDraft(text)
    return true
  }, [canSuggest, sessionId, inputActions, nextPromptModel])

  const dismissNextPrompt = useCallback((): boolean => {
    if (!canSuggest || sessionId === undefined) return false
    return nextPromptModel.dismiss(sessionId)
  }, [canSuggest, sessionId, nextPromptModel])

  const regenerateNextPrompt = useCallback((): void => {
    if (!canSuggest || sessionId === undefined || requestNextPrompt === undefined) return
    nextPromptModel.regenerate(sessionId, requestNextPrompt)
  }, [canSuggest, sessionId, requestNextPrompt, nextPromptModel])

  const nextPromptGate = useRef({
    active: false,
    commandMenuOpen: false,
    acceptNextPrompt,
    dismissNextPrompt,
  })
  nextPromptGate.current = {
    active: nextPrompt !== null && canSuggest,
    commandMenuOpen,
    acceptNextPrompt,
    dismissNextPrompt,
  }

  useEffect(() => {
    if (editor === null) return
    const isComposing = (event: globalThis.KeyboardEvent): boolean =>
      event.isComposing || editor.isComposing()
      || Boolean(editor.getRootElement()?.hasAttribute('data-composer-composing'))
    const unregisterTab = editor.registerCommand(KEY_TAB_COMMAND, (event) => {
      const current = nextPromptGate.current
      if (!current.active || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || isComposing(event)) {
        return false
      }
      if (!current.acceptNextPrompt()) return false
      event.preventDefault()
      return true
    }, COMMAND_PRIORITY_HIGH)
    const unregisterEscape = editor.registerCommand(KEY_ESCAPE_COMMAND, (event) => {
      const current = nextPromptGate.current
      if (!current.active || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
        || current.commandMenuOpen || isComposing(event)) {
        return false
      }
      if (!current.dismissNextPrompt()) return false
      event.preventDefault()
      return true
    }, COMMAND_PRIORITY_HIGH)
    return () => {
      unregisterTab()
      unregisterEscape()
    }
  }, [editor])

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const onPickFiles = (e: ChangeEvent<HTMLInputElement>): void => {
    const picked = e.target.files === null ? [] : [...e.target.files]
    // Reset so picking the same file again re-fires the change event.
    e.target.value = ''
    if (picked.length > 0) intakeFiles(picked)
  }

  // File-image drops live on `conversation.input.attachments`. Mention payloads
  // (`application/x-dshd-composer-mention`) are claimed here once for the
  // resident surface lifetime and dispatched to the active session's keyboard.
  useEffect(() => {
    const hasMention = (event: globalThis.DragEvent): boolean =>
      event.dataTransfer?.types.includes(COMPOSER_MENTION_DRAG_TYPE) ?? false
    const onDragOver = (event: globalThis.DragEvent): void => {
      if (!hasMention(event)) return
      event.preventDefault()
    }
    const onDrop = (event: globalThis.DragEvent): void => {
      if (!hasMention(event)) return
      event.preventDefault()
      const mention = event.dataTransfer?.getData(COMPOSER_MENTION_DRAG_TYPE) ?? ''
      const activeKeyboard = keyboardRef.current
      if (mention.length === 0 || activeKeyboard === undefined) return
      const current = activeKeyboard.snapshot.draft
      activeKeyboard.paste(current.length === 0 ? mention : ` ${mention}`)
    }
    document.addEventListener('dragover', onDragOver)
    document.addEventListener('drop', onDrop)
    return () => {
      document.removeEventListener('dragover', onDragOver)
      document.removeEventListener('drop', onDrop)
    }
  }, [])

  // The keymap handlers read live bar state through this ref so the editor
  // registration survives re-renders and session switches without re-arming.
  const gate = useRef({
    locked, machineBusy, canSteerQueue, running, steeringAvailable, busyEnter,
    intakeFiles, uploadsPending, uploadsHeldText, showToast, canAcceptDrop,
  })
  gate.current = {
    locked, machineBusy, canSteerQueue, running, steeringAvailable, busyEnter,
    intakeFiles, uploadsPending, uploadsHeldText, showToast, canAcceptDrop,
  }

  useEffect(() => {
    if (keyboard === undefined) return
    return installDraftFilePicker(keyboard, gate, fileInputRef)
  }, [keyboard])

  useEffect(() => {
    if (editor === null) return
    return installDraftKeymap(editor, () => keyboardRef.current, gate)
  }, [editor])

  useEffect(() => {
    if (editor === null) return
    return installDraftKeyboardDismissal(editor, cardRef)
  }, [editor])

  // A document paste outside an editable control addresses at most one
  // mounted composer; the shared route elects it from focus and the main
  // occurrence.
  useEffect(() => registerFileIntake({
    // The card is an unconditional descendant attached before this effect.
    card: cardRef.current as HTMLDivElement,
    occurrence,
    accepts: () => gate.current.canAcceptDrop,
    add: (files, directories) => { gate.current.intakeFiles(files, directories) },
  }), [registerFileIntake, occurrence])

  const prevCollapsedRef = useRef<boolean | null>(null)
  useLayoutEffect(() => {
    const prev = prevCollapsedRef.current
    prevCollapsedRef.current = isCollapsed
    const card = cardRef.current
    if (card === null || prev === null || prev === isCollapsed) return
    const reducedMotion = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (document.documentElement.hasAttribute('data-dsh-minimal') || reducedMotion) {
      delete card.dataset.composerCollapseTransition
      return
    }
    card.dataset.composerCollapseTransition = isCollapsed ? 'collapse' : 'expand'
  }, [isCollapsed])

  useLayoutEffect(() => {
    if (!isCollapsed) return
    const dockShell = dockShellRef.current
    const active = document.activeElement
    if (dockShell !== null && active instanceof HTMLElement && dockShell.contains(active)) {
      active.blur()
    }
  }, [isCollapsed])

  useEffect(() => {
    const card = cardRef.current
    if (card === null) return
    const clearTransition = (event: AnimationEvent): void => {
      if (event.target === card) delete card.dataset.composerCollapseTransition
    }
    card.addEventListener('animationend', clearTransition)
    card.addEventListener('animationcancel', clearTransition)
    return () => {
      card.removeEventListener('animationend', clearTransition)
      card.removeEventListener('animationcancel', clearTransition)
      delete card.dataset.composerCollapseTransition
    }
  }, [])

  // Button presses steal focus from the editor; suppress at mousedown so
  // typing continues seamlessly. Lexical's focus() carries preventScroll and
  // restores the previous selection, so no reveal is needed: the caret has
  // not moved, and the next keystroke gets the browser's native one.
  // When collapsed into a bar, prevent stealing focus without forcing editor focus.
  const keepFocus = (e: MouseEvent<HTMLButtonElement>): void => {
    if (isCollapsed) {
      e.preventDefault()
      return
    }
    keepDraftFocus(e, editor)
  }

  const onCardPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (workspaceTrigger) {
      e.stopPropagation()
    }
  }

  const onCardClick = (): void => {
    if (workspaceTrigger) {
      onRequestWorkspace()
    }
  }

  const onCardMouseDown = (e: MouseEvent<HTMLDivElement>): void => {
    if (!editable || editor === null || e.button !== 0 || e.defaultPrevented) return
    const target = e.target as Element
    if (!e.currentTarget.contains(target)) return
    // Only an element outside the composer overlays moves the caret; a text target has no `closest` and keeps the browser default.
    if ((target as Partial<Element>).closest?.('[data-composer-overlay]') !== null) return
    if (scrollRef.current?.contains(target)) return
    const control = target.closest('button, a, input, select, textarea, [role="button"], [contenteditable], [tabindex]')
    if (control !== null && control !== e.currentTarget && e.currentTarget.contains(control)) return
    e.preventDefault()
    // Lexical's stored selection can lag behind native caret moves, so calling
    // editor.focus() on a focused editor can restore an older caret.
    if (document.activeElement !== editor.getRootElement()) focusDraftEditor(editor, revealSelection)
  }

  const onToggleCommandMenu = (): void => {
    if (keyboard === undefined) return
    // The menu is a combobox over the editor, so the keyboard has to be there
    // before the launcher opens it: activating the button from the keyboard
    // leaves focus on the button, and restoring it afterwards would re-track an
    // empty draft and close the menu again.
    if (editor !== null) focusDraftEditor(editor, revealSelection)
    toggleCommandMenu?.(keyboard.caretSpan())
  }

  // The no-session Workspace trigger: the resident editable div acts as the
  // picker trigger for keyboard users (no editor is bound in this state).
  const onWorkspaceKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>): void => {
    if (!workspaceTrigger) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onRequestWorkspace()
    }
  }, [onRequestWorkspace, workspaceTrigger])

  // A running composer keeps Stop while its draft is empty or the owner blocks
  // input; an actionable draft gets the busy Send action, delivered through
  // the same mode plain Enter resolves to. Continuable children use the same
  // seat as ordinary Sessions. The label names the delivery mode only when the
  // click would deliver a plain message right now — an enabled button (no
  // pending upload) over a non-empty draft that is neither a claimed command
  // nor a `/` line headed for adjudication — so it never describes a delivery
  // the click cannot or does not perform; every other state keeps plain Send.
  const primaryStops = running && steeringAvailable && !sending && (empty || restoringImages || blocked !== undefined)
  const primaryRetries = !running && !restoringImages && subagent === null && empty && retryableFailure !== undefined
    && !pendingHumanInput && open && !submissionPending && !disabled && !hasQueuedTurns
    && inputPhase === 'plain' && retry !== undefined
  // Disabled native buttons may omit mouseleave; their tooltip must close from state.
  const primaryDisabled = primaryStops ? stopAction === undefined
    : (!primaryRetries && empty) || disabled || machineBusy || uploadsPending
  const interruptible = running && steeringAvailable && sending
  const primarySubmitMode = resolveSubmitMode(busyEnter, running, 'enter', steeringAvailable)
  const plainMessageDraft = !empty && inputPhase === 'plain' && !draftStartsWithSlash
  const primaryBusy = sending || (restoringImages && !restoreMessage && !primaryStops)
  const primaryLabel = primaryStops
    ? t('input.stop')
    : primaryBusy
      ? t(restoringImages ? 'image.loading' : 'input.sending')
      : primaryRetries
        ? t('input.continue')
        : running && steeringAvailable && !disabled && !uploadsPending && plainMessageDraft
          ? t(primarySubmitMode === 'steer' ? 'input.send.steer' : 'input.send.queue')
          : t('input.send')
  const onPrimary = (): void => {
    if (primaryStops) {
      stopAction?.()
      return
    }
    if (primaryRetries) {
      retry(retryableFailure)
      return
    }
    if (keyboard === undefined) return // absent machine: the button is disabled
    /* v8 ignore next -- defensive: the primary button is disabled for empty, disabled, and pending-upload states. */
    if (!empty && !disabled && !machineBusy && !uploadsPending) keyboard.submit(primarySubmitMode, 'click')
  }

  // Claim ghost hint: rendered by CSS as generated content after the last
  // paragraph while the claim's args are blank (a hint implies a single-line
  // token draft). The translated per-command hint wins over the claim's own.
  const hint = ((): string | null => {
    if (rawHint === null) return null
    const hintKey = `hint.${claimCommandName === 'goal' && hasGoal ? 'goal.active' : claimCommandName}`
    // Dynamic lookup by claimed command name: unknown commands miss the
    // dictionary and keep the machine's own hint, so the call is wide.
    const translated = (t as Translate)(hintKey)
    return translated !== hintKey ? translated : rawHint
  })()

  // The placeholder yields only to a suggestion that is actually drawn; the collapsed bar draws none.
  const shownNextPrompt = !isCollapsed && canSuggest && nextPrompt?.text != null ? nextPrompt.text : null
  const placeholderText = placeholder ?? (disabled
    ? t('placeholder.unavailable')
    : managed
      ? t('placeholder.managed')
      // The steer hint deliberately outranks the plan placeholder:
      // while it shows, the whole-queue gesture is genuinely available
      // (the gate never consults plan mode), so the actionable hint wins.
      : canSteerQueue
        ? t('placeholder.steerQueue')
        : planActive ? t('placeholder.plan') : t('placeholder.default'))

  const inputVars: Record<string, string> = {}
  if (typingFxTextColor !== null) inputVars['--dsh-typing-fx-text-color'] = typingFxTextColor
  const inputStyle = Object.keys(inputVars).length === 0 ? undefined : inputVars as CSSProperties

  return (
    <div
      className={clsx(css.root, variant === 'hero' && css.hero)}
      data-composer-collapsed={isCollapsed ? '' : undefined}
    >
      {toast !== null && (
        <Toast
          key={toast.seq}
          tone={toast.level === 'error' ? 'error' : undefined}
          text={toast.text}
          dismissLabel={t('input.dismissNotice')}
          anchor={cardRef.current}
          onDone={dismissToast}
        />
      )}
      {/* Trigger clicks land on the card, not the editor: the toolbar row's
          disabled controls swallow clicks otherwise (the CSS state disarms
          their pointer events), so the WHOLE capsule is the pick target.
          pointerdown stops here so the Menu's outside-close cannot race the
          click's reopen (close-then-open flickers the chip's open echo). */}
      <div
        ref={cardRef}
        tabIndex={-1}
        className={clsx(
          css.card,
          workspaceTrigger && css.cardWorkspaceTrigger,
        )}
        data-composer-card
        data-dsh-composer
        data-beam={showBeam || undefined}
        data-composer-collapsed={isCollapsed ? '' : undefined}
        onClick={onCardClick}
        onPointerDown={onCardPointerDown}
        onMouseDown={onCardMouseDown}
      >
        {composerResize && !workspaceTrigger && !isCollapsed && (
          <ComposerResizeHandles
            t={t}
            onPointerDown={onResizePointerDown}
            onPointerMove={onResizePointerMove}
            onPointerUp={onResizePointerUp}
          />
        )}
        {/* One unfiltered wrapper owns pointer-events:none. Chromium compositor
            hit-testing ignores that declaration on the filtered bloom child, so
            a sibling wrapper is what keeps the toolbar reachable while the
            send/think beam is live. */}
        <ComposerBeam active={showBeam} appearance={composerBeamStyle} />
        <div className={css.cardBody}>
          {sessionId !== undefined && (
            <div className={css.overlayAnchor} data-composer-overlay>{renderSlot('conversation.input.overlay', {})}</div>
          )}
          {accessory !== undefined && <div className={css.accessory}>{accessory}</div>}
          {restoreMessage && !removed && (
            <div className={css.restoreRow}>
              <span role="status">{restoreMessage}</span>
              <Button type="button" size="sm" variant="ghost" onMouseDown={keepFocus} onClick={() => keyboard?.resolveImageRestore('retry')}>
                {t('retry')}
              </Button>
              <Button type="button" size="sm" variant="ghost" onMouseDown={keepFocus} onClick={() => keyboard?.resolveImageRestore('discard')}>
                {t('image.discard')}
              </Button>
            </div>
          )}
          {edit !== null && (
            <div className={clsx(css.editRow, hasQueuedTurns && css.editRowQueued)} role="status" data-edit-session>
              <span className={css.editLabel}>{edit.label}</span>
              <Tooltip label={t('input.editCancel')} side="top" delayMs={500}>
                <button
                  type="button"
                  className={css.editCancel}
                  aria-label={t('input.editCancel')}
                  aria-keyshortcuts="Escape"
                  disabled={machineBusy}
                  onMouseDown={keepFocus}
                  onClick={() => keyboard?.cancelEdit()}
                >
                  <IconCloseOutline16 size={14} />
                </button>
              </Tooltip>
            </div>
          )}
          {renderSlot('conversation.input.attachments', {
            attachments,
            canAcceptDrop,
            onAddFiles: intakeFiles,
            onRemoveAttachment: (id) => { removeAttachment?.(id) },
            uploads,
            onRetryFile: (id) => { retryFileUpload?.(id) },
            uploadFailureText: reason => attachmentErrorText(t, reason, imageLimits),
            dropLimits: imageLimits === undefined ? undefined : {
              count: imageLimits.maxImagesPerMessage,
              size: imageSizeText(imageLimits.maxImageBytes),
            },
          })}
          {/* One scrollport, one text surface: the contenteditable grows with
            its content and .scroll — capped at 14 lines in CSS — is the only
            thing that scrolls. Chips are decorator portals inside the same
            surface, so wrapping, caret geometry, and scrolling are the
            browser's own. */}
          <DraftEditor
            classNames={css}
            editor={editor}
            scrollRef={scrollRef}
            editable={editable}
            editorDisabled={editorDisabled}
            phase={inputPhase ?? 'inert'}
            placeholderText={placeholderText}
            placeholderSessionId={editable && !canSteerQueue ? sessionId : undefined}
            renderSlotChain={renderSlotChain}
            ariaLabel={workspaceTrigger ? t('hero.chooseWorkspace') : placeholderText}
            workspaceTrigger={workspaceTrigger}
            workspacePickerOpen={workspacePickerOpen}
            onWorkspaceKeyDown={onWorkspaceKeyDown}
            hint={hint}
            showPlaceholder={draftEmpty && attachments.length === 0 && !claimActive && shownNextPrompt === null}
            inputStyle={inputStyle}
            typingFxCaret={typingFx && typingFxStyle.cursor !== 'native' ? typingFxStyle.cursor : undefined}
            layers={(
              <>
                <TypingFxLayer
                  editor={workspaceTrigger ? null : editor}
                  enabled={typingFx}
                  style={typingFxStyle}
                />
                {shownNextPrompt !== null && (
                  <div className={clsx(css.placeholder, css.nextPrompt)} data-next-prompt>
                    <Tooltip label={`${shownNextPrompt} · ${t('input.nextPrompt.hint')}`} side="top" delayMs={500}>
                      <button
                        type="button"
                        className={css.nextPromptAccept}
                        aria-label={`${t('input.nextPrompt.accept')}: ${shownNextPrompt}`}
                        aria-keyshortcuts="Tab"
                        onMouseDown={keepFocus}
                        onClick={acceptNextPrompt}
                      >
                        <span className={css.nextPromptText}>{shownNextPrompt}</span>
                        <kbd className={css.nextPromptKey} aria-hidden>Tab</kbd>
                      </button>
                    </Tooltip>
                    <Tooltip label={t('input.nextPrompt.regenerate')} side="top" delayMs={500}>
                      <button
                        type="button"
                        className={css.nextPromptRegenerate}
                        aria-label={t('input.nextPrompt.regenerate')}
                        aria-busy={regeneratingNextPrompt || undefined}
                        disabled={regeneratingNextPrompt}
                        onMouseDown={keepFocus}
                        onClick={regenerateNextPrompt}
                      >
                        <IconRefreshOutline14 className={clsx(regeneratingNextPrompt && css.nextPromptSpin)} />
                      </button>
                    </Tooltip>
                  </div>
                )}
              </>
            )}
          />
          <div className={css.row}>
            <div className={css.tools}>
              <Tooltip label={t('input.commands')} side="top" delayMs={500} portal>
                <button
                  type="button"
                  className={css.add}
                  aria-label={t('input.commands')}
                  aria-haspopup="listbox"
                  aria-expanded={commandMenuOpen}
                  disabled={locked || toggleCommandMenu === undefined}
                  onMouseDown={keepFocus}
                  onClick={onToggleCommandMenu}
                >
                  <IconPlusOutline16 size={14} />
                </button>
              </Tooltip>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={continuable ? IMAGE_MEDIA_TYPES.join(',') : undefined}
                disabled={!canAcceptDrop}
                hidden
                onChange={onPickFiles}
              />
              <div className={css.modes}>
                {managed || sessionId === undefined
                  ? null
                  : renderSlot('conversation.input.permission', { locked })}
                {!managed && (sessionId === undefined ? null : renderSlot('conversation.input.plan', { locked }))}
              </div>
              {!hasInput || sessionId === undefined
                ? null
                : renderSlot('conversation.input.left', {})}
            </div>
            <div className={css.trailing}>
              <div className={css.trailingSecondary}>
                {!hasInput || sessionId === undefined
                  ? null
                  : renderSlot('conversation.input.right', {})}
                {managed ? null : <ContextMeter useProjection={useProjection} t={t} Portal={Portal} />}
                {managed
                  ? (sessionId === undefined ? null : renderSlot('conversation.input.managed', { locked: modelSeatLocked }))
                  : (sessionId === undefined ? null : renderSlot('conversation.input.model', { locked: modelSeatLocked }))}
              </div>
              {interruptible && !cancelDenied && (
                <Tooltip label={t('input.stop')} shortcutKeys={stopKeys} side="top" delayMs={500} disabled={stopAction === undefined} portal>
                  <button
                    type="button"
                    className={css.primary}
                    data-composer-primary=""
                    aria-label={t('input.stop')}
                    disabled={stopAction === undefined}
                    onMouseDown={keepFocus}
                    onClick={stopAction}
                  >
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                      <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                    </svg>
                  </button>
                </Tooltip>
              )}
              {(primaryStops ? cancelDenied : promptDenied) ? null : (
                <Tooltip label={primaryStops ? t('input.stop') : primaryLabel} shortcutKeys={primaryStops ? stopKeys : undefined} side="top" delayMs={500} disabled={primaryDisabled} portal>
                  <button
                    type="button"
                    className={css.primary}
                    data-composer-primary=""
                    aria-label={primaryLabel}
                    data-continue={primaryRetries && !sending ? '' : undefined}
                    aria-busy={primaryBusy}
                    data-sending={sending ? '' : undefined}
                    disabled={primaryDisabled}
                    onMouseDown={keepFocus}
                    onClick={onPrimary}
                  >
                    {primaryStops ? (
                      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                        <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                      </svg>
                    ) : primaryBusy ? (
                      <svg className={css.sendingSpinner} viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" />
                        <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      </svg>
                    ) : primaryRetries ? (
                      <>
                        <IconTriangleRightFillRegular size={16} className={css.continueIcon} />
                        <span className={css.continueLabel}>{primaryLabel}</span>
                      </>
                    ) : (
                      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                        <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" />
                      </svg>
                    )}
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
        </div>
      </div>
      <div
        ref={dockShellRef}
        className={css.dockShell}
        aria-hidden={isCollapsed ? true : undefined}
        inert={isCollapsed || undefined}
      >
        <div ref={dockRef} className={css.dock} data-composer-dock data-composer-footer={variant === 'composer' && !managed ? '' : undefined}>
          {!managed && (
            <div ref={dockLeadingRef} className={css.dockLeading}>
              {renderSlot('conversation.composer.dock.leading', { variant, openWithDraft, onOpenWorkspacePicker })}
            </div>
          )}
          {hasInput && sessionId !== undefined && !managed && (
            <div ref={dockTrailingRef} className={css.dockTrailing} hidden={variant !== 'composer'}>
              {renderSlot('conversation.composer.dock', {})}
            </div>
          )}
        </div>
      </div>
    </div>
  )
})
