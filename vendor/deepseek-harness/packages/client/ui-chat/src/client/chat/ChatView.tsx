// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Fenwick-tree virtualization bounds mounted rows
// before creation while preserving semantic reading anchors, Ctrl+F, and Ctrl+A.

import { startTransition, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type {
  NodeKey, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import {
  Button, FenceCodeBlock, IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconWarningOutlineRegular,
  MarkdownDelegateProvider, Modal, StateDot,
  type MarkdownDelegateFenceInfo, type MarkdownMenuTarget,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MarkdownPreviewImage } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isAtOrOutside } from '../contract/group-tree.ts'
import type { ChatFlowHookContext, ChatViewSlotProps, OpenFileOptions } from '../contract/slots.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { markdownLabels } from '../markdown-labels.ts'
import { TurnNavigator } from './TurnNavigator.tsx'
import { ChatAside } from './ChatAside.tsx'
import { ChatProgressiveMountContext } from './ChatFlow.tsx'
import { TranscriptCommit } from './TranscriptCommit.tsx'
import { foldedRowKeys } from './folded-rows.ts'
import { TranscriptFindBar, TranscriptSelectAllBar } from './TranscriptOverlays.tsx'
import { mergeTurnRailItems } from './turn-rail-items.ts'
import { useTextInteraction } from './text-interaction.ts'
import { useChatScroll } from './use-chat-scroll.ts'
import { useTranscriptVirtualizer } from './use-transcript-virtualizer.ts'
import { useTranscriptCommands } from './use-transcript-commands.ts'
import { fileMediaUrl, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import css from './ChatView.module.css'
import overlayCss from './TranscriptOverlays.module.css'

/** Host/OS refusal text for the file-open dialog; empty throws keep a locale fallback. */
function openFailureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? fallback : message
}

const OFFLINE_OPEN_MESSAGE_RE = /Target shared device is offline|Peer device is currently offline|Source device is offline|来源设备当前离线/i

/** Recognize an offline open failure even when an unmarked transport wrapped it as gateway/internal. */
function isOfflineOpenError(error: { readonly code: string; readonly message: string }): boolean {
  return error.code === 'target/offline' || error.code === 'peer/offline' || OFFLINE_OPEN_MESSAGE_RE.test(error.message)
}

/**
 * Durable input identities suppress matching echoes in the same render.
 * The last input's Turn also distinguishes an empty opening control from
 * one whose human input or trigger notice is already present.
 */
function observedInputs(
  order: readonly string[],
  nodes: ChatSnapshot['nodes'],
): { readonly rpcIds: ReadonlySet<string>; readonly lastInputTurn: number | undefined } {
  const observed = new Set<string>()
  let lastInputTurn: number | undefined
  for (const key of order) {
    const node = nodes.get(key)
    if (node === undefined || !isAtOrOutside(node, 'input')) continue
    if (node.location.kind === 'turn' || node.location.kind === 'step') lastInputTurn = node.location.turn.turn
    const data: unknown = node.data
    const source = typeof data === 'object' && data !== null && 'source' in data ? data.source : undefined
    if (typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'user'
      && 'rpcId' in source && typeof source.rpcId === 'string') observed.add(source.rpcId)
  }
  return { rpcIds: observed, lastInputTurn }
}

type PendingInput = PendingSubmission | InboxState['next-step'][number]

/** How long fold transitions stay enabled after a Turn stops running. */
const MOTION_TAIL_MS = 800

/**
 * The chat view slot entry: pure component over the composed props; each
 * visible business Node in the Fenwick-bounded range crosses the keyed renderer seat.
 */
export function ChatView({
  useSession, useChat, useConversation, useSessions, renderSlot, actions,
  sessionId, active = true, openFile, openExternalLink, resolveFilePath, useContextMenu,
  retryHistory, loadOlder, consumeOlder, loadThrough, loadImage, inspectCall, inspectRequest, chatScroll, forkAt, useStore,
  usePresentation, useProjection, useInteractionIds, dispatchInteraction, t, fileDrag,
}: Pick<ChatViewSlotProps,
  | 'useSession' | 'useChat' | 'useConversation' | 'useSessions' | 'renderSlot' | 'actions'
  | 'sessionId' | 'openFile' | 'openExternalLink' | 'resolveFilePath' | 'useContextMenu'
  | 'retryHistory' | 'loadOlder' | 'consumeOlder' | 'loadThrough' | 'loadImage' | 'inspectCall' | 'inspectRequest' | 'chatScroll' | 'forkAt' | 'useStore'
  | 'usePresentation' | 'useProjection' | 'useInteractionIds' | 'dispatchInteraction' | 't' | 'fileDrag'
> & { readonly active?: boolean }) {
  const frameRef = useRef<HTMLDivElement>(null)
  const { getTriggerProps } = useContextMenu()
  const getMarkdownTriggerProps = useCallback((target: MarkdownMenuTarget) => getTriggerProps(() => {
    switch (target.kind) {
      case 'file': return { kind: 'file', value: { sessionId, path: resolveFilePath(target.path),
        ...(target.line === undefined ? {} : { line: target.line }) } }
      case 'url': return { kind: 'url', value: { sessionId, url: target.url } }
      case 'image': return { kind: 'image', value: { sessionId, url: target.url,
        ...(target.name === undefined ? {} : { name: target.name }),
        ...(target.mediaType === undefined ? {} : { mediaType: target.mediaType }),
        ...(target.path === undefined ? {} : { path: resolveFilePath(target.path) }) } }
    }
  }), [getTriggerProps, resolveFilePath, sessionId])
  const order = useChat(s => s.order)
  const groupedEntries = useConversation(snapshot => snapshot.views.grouped('chat')?.entries)
  const groupedView = useConversation(snapshot => snapshot.views.grouped('chat'))
  const entries = useMemo<readonly RenderEntry[]>(() => groupedEntries
    ?? order.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedEntries, order])
  const nodeStore = useChat(s => s.nodes)
  // A folded Conversation withholds inherited history: the Chat requests no older pages and shows no history control.
  const inheritedFolded = useConversation(snapshot => snapshot.inheritedHistoryFolded === true)
  const hasMore = useSession(s => s.hasMore) && !inheritedFolded
  const deferCompletedTurns = usePresentation(policy => policy.collapseTiming === 'next-input')
  const transcriptView = usePresentation(policy => policy.mode)
  const foldedReplies = usePresentation(policy => policy.foldedReplies)
  const foldCompleted = usePresentation(policy => policy.foldCompletedTurns)
  const turnProcesses = useStore(state => state.turnProcesses)
  const layoutMode = `${transcriptView}:${foldedReplies}`
  // The rail's items are accumulated in the Chat snapshot, so this selector is
  // both the data and its change signal: the array identity moves only when a
  // Turn enters, leaves, or changes its preview.
  const turnNavigationItems = useChat(s => s.navigation.items())
  // Host-computed whole-log outline; the merge is view-layer only (the
  // conversation snapshot never carries projection values). A folded
  // Conversation keeps the whole-log outline out: it points into the withheld history.
  const turnOutline = useProjection('turnOutline')
  const railItems = useMemo(
    () => mergeTurnRailItems(turnNavigationItems, inheritedFolded ? undefined : turnOutline),
    [turnNavigationItems, turnOutline, inheritedFolded],
  )
  const inbox = useProjection('inbox') as InboxState | undefined
  // Workspace root off the session list row: path summaries display relative to it.
  const cwd = useSessions(s => sessionWorkingDirectory(s.byId[sessionId]))
  const projectOwned = useSessions(s => s.byId[sessionId]?.presentation?.owner === 'project')
  // The directory the Session works in now: a relative image target resolves from it, as a relative link does.
  const directory = useSessions(s => selectSessionDirectory(s, sessionId))
  const fileImages = useMemo(() => ({
    fileDrag,
    resolve: (path: string) => fileMediaUrl(document.baseURI, resolveWorkspacePath(directory, path)),
    resourceAddress: (path: string) => sessionFileAddress(sessionId, resolveWorkspacePath(directory, path)),
    labels: {
      open: t('image.open'), loading: t('image.loading'), failed: t('image.failed'),
      dialog: t('image.dialog'), close: t('image.close'),
    },
  }), [directory, t, fileDrag, sessionId])
  const codeLabels = useMemo(() => markdownLabels(t).code, [t])
  // Every fence in the flow dispatches by language; the content is the plain
  // code block, so a language without a layer renders as code without diff rows.
  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => renderSlot('conversation.chat.markdown.fence', fence, {
    entryKey: fence.lang,
    children: (
      <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={codeLabels} diff={false} />
    ),
  }), [renderSlot, codeLabels])
  const running = useSession(s => s.running)
  // Fold transitions run while a Turn is live, while an input is pending, and briefly after settling.
  const [motionTail, setMotionTail] = useState(false)
  useEffect(() => {
    if (!deferCompletedTurns) {
      setMotionTail(false)
      return
    }
    if (running) {
      setMotionTail(true)
      return
    }
    if (!motionTail) return
    const timer = setTimeout(() => { setMotionTail(false) }, MOTION_TAIL_MS)
    return () => { clearTimeout(timer) }
  }, [running, deferCompletedTurns, motionTail])
  const openState = useSession(s => s.openState)
  const openError = useSession(s => s.openError)
  const loadingOlder = useSession(s => s.loadingOlder)
  const historyFailure = openState === 'error' && openError !== null ? openError : null
  const historyLoadStatus = useSession(s => s.historyLoadStatus)
  const historyWasPartial = useSession(s => s.historyWasPartial)
  const [fileOpenError, setFileOpenError] = useState<{ path: string; message: string } | null>(null)
  const [fileOpenBusy, setFileOpenBusy] = useState(false)
  // Close/retry must ignore a settlement that started before the latest
  // gesture; otherwise a cancelled in-flight refusal reopens the dialog.
  const fileOpenRequest = useRef(0)

  const requestOpenFile = useCallback((path: string, options?: OpenFileOptions) => {
    const id = ++fileOpenRequest.current
    setFileOpenBusy(true)
    void (options === undefined ? openFile(path) : openFile(path, options)).then(
      () => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError(null)
        setFileOpenBusy(false)
      },
      (error: unknown) => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError({
          path,
          message: openFailureMessage(
            error,
            t('fileOpen.unknown'),
          ),
        })
        setFileOpenBusy(false)
      },
    )
  }, [openFile, t])

  const closeFileOpenError = useCallback(() => {
    fileOpenRequest.current += 1
    setFileOpenError(null)
    setFileOpenBusy(false)
  }, [])

  const retryFileOpen = useCallback(() => {
    if (fileOpenError !== null) requestOpenFile(fileOpenError.path)
  }, [fileOpenError, requestOpenFile])

  const inboxSteering = useMemo(
    () => inbox?.['next-step'].filter(message => message.source.kind === 'user') ?? [],
    [inbox],
  )
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  // Submission echoes still awaiting their durable counterpart. `order` is the
  // recompute trigger: durable user material always arrives as an append, and
  // every append replaces the order array.
  const [visibleSubmissions, lastInputTurn] = useMemo(() => {
    if (pendingSubmissions.length === 0) return [pendingSubmissions, undefined] as const
    const observed = observedInputs(order, nodeStore)
    return [pendingSubmissions.filter(submission => (
      submission.placement !== 'queued' && !observed.rpcIds.has(submission.requestId)
    )), observed.lastInputTurn] as const
  }, [pendingSubmissions, order, nodeStore])
  const pendingInputs = useMemo(() => {
    const local = new Map(visibleSubmissions.map(submission => [submission.requestId, submission]))
    // Admitted local identities outlive their bubbles until the Inbox claim watermark.
    const localIds = new Set(pendingSubmissions.filter(submission => submission.placement !== 'queued')
      .map(submission => submission.requestId))
    const pending = inboxSteering.flatMap<PendingInput>((item) => {
      const source = item.source
      if (source.kind !== 'user' || !('rpcId' in source)) return [item]
      const submission = local.get(source.rpcId)
      if (submission === undefined) return localIds.has(source.rpcId) ? [] : [item]
      local.delete(source.rpcId)
      return [submission]
    })
    return [...pending, ...local.values()]
  }, [inboxSteering, pendingSubmissions, visibleSubmissions])
  const [imagePreview, setImagePreview] = useState<{ src: string; alt: string; open: boolean } | null>(null)
  const openImage = useCallback((image: MarkdownPreviewImage) => {
    setImagePreview({ src: image.src, alt: image.alt, open: true })
  }, [])
  const closeImagePreview = useCallback(() => {
    setImagePreview(preview => preview === null ? null : { ...preview, open: false })
  }, [])
  const deferCollapse = deferCompletedTurns
    && !pendingInputs.some(item => 'requestId' in item && item.placement === 'transcript')

  const firstKey = order[0]
  const firstSeq = firstKey === undefined ? null : nodeStore.get(firstKey)?.anchorSeq ?? null
  const lastKey = order.at(-1) ?? null
  const latestSteering = pendingInputs.findLast(item => 'source' in item)
  const steeringId = latestSteering?.source.kind === 'user' && 'rpcId' in latestSteering.source
    ? latestSteering.source.rpcId : latestSteering?.id ?? null

  const scroll = useChatScroll({
    sessionId,
    active,
    isOpen: openState === 'open',
    order, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, chatScroll,
    loadOlder, consumeOlder, loadThrough, deferCompletedTurns,
    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === 'user',
    steeringId,
    submissionId: visibleSubmissions.at(-1)?.requestId ?? null,
    submissionSteers: visibleSubmissions.at(-1)?.placement === 'steering',
    loadedTurns: turnNavigationItems,
    transcriptView,
  })

  const foldedRows = useMemo(() => foldedRowKeys({
    entries, nodeStore, groupedView, turnProcesses, foldCompleted, keepReplies: foldedReplies === 'all', deferCollapse,
  }), [entries, nodeStore, groupedView, turnProcesses, foldCompleted, foldedReplies, deferCollapse, running])
  const virtualizer = useTranscriptVirtualizer({
    sessionId,
    entries,
    foldedRows,
    nodeStore,
    groupedView,
    layoutMode,
    initialPosition: chatScroll.read(),
    viewport: scroll.viewport,
  })

  // Bind virtualizer bridge synchronously before useChatScroll's mount/switch useLayoutEffect
  // so saved-anchor restoration can reveal unmounted blocks on the very first layout pass.
  const virtualizerRef = useRef(virtualizer)
  virtualizerRef.current = virtualizer
  const virtualBridgeRef = useRef<ReturnType<typeof scroll.viewport.bindVirtualizer> | null>(null)
  if (virtualBridgeRef.current === null) {
    virtualBridgeRef.current = scroll.viewport.bindVirtualizer({
      onScroll: (fromReader) => { virtualizerRef.current.onScroll(fromReader) },
      onLayout: (height, width) => { virtualizerRef.current.onLayout(height, width) },
      onCommit: () => virtualizerRef.current.onCommit(),
      cover: () => { virtualizerRef.current.cover() },
      isFolding: () => virtualizerRef.current.isFolding(),
      revealTurn: (turn, key) => virtualizerRef.current.revealTurn(turn, key),
      revealKey: (key, align) => virtualizerRef.current.revealKey(key, align),
      turnAtOffset: offset => virtualizerRef.current.turnAtOffset(offset),
    })
  }
  useLayoutEffect(() => () => {
    virtualBridgeRef.current?.()
    virtualBridgeRef.current = null
  }, [scroll.viewport])

  const revealTurnProcessForSearch = useCallback((turn: number) => {
    const turnKeys = nodeStore.values()
    for (const node of turnKeys) {
      if (node.kind === 'turn-process' && node.location.kind === 'turn' && node.location.turn.turn === turn) {
        const proc = nodeStore.processSource(node.key).getSnapshot()
        if (proc !== undefined) {
          actions.setTurnProcessOpen(proc.spec.turn, proc.spec.answerStep ?? 0, true)
          return
        }
      }
    }
    actions.setTurnProcessOpen(turn, 0, true)
  }, [actions, nodeStore])

  const commands = useTranscriptCommands({
    sessionId,
    enabled: active,
    entries,
    nodeStore,
    groupedView,
    frameRef,
    viewport: scroll.viewport,
    virtualizer,
    onReveal: scroll.leaveTail,
    onRevealTurnProcess: revealTurnProcessForSearch,
  })

  const navigate = useCallback<typeof scroll.navigateToTurn>(item => {
    scroll.navigateToTurn(item)
  }, [scroll.navigateToTurn])
  const { listRef } = scroll
  const focusTranscript = useCallback(() => { listRef.current?.focus({ preventScroll: true }) }, [listRef])
  const interactionSurfaceRef = useRef<HTMLDivElement>(null)
  const interactionIds = useInteractionIds(ids => ids)
  const textInteraction = useTextInteraction(scroll.columnRef, interactionSurfaceRef, dispatchInteraction, interactionIds)
  const flowContext = useMemo<ChatFlowHookContext>(() => ({ motion: scroll.motion }), [scroll.motion])
  const virtualWindow = useMemo(() => ({
    start: virtualizer.window.start,
    end: virtualizer.window.end,
    topSpacer: virtualizer.window.topSpacer,
    bottomSpacer: virtualizer.window.bottomSpacer,
  }), [
    virtualizer.window.start,
    virtualizer.window.end,
    virtualizer.window.topSpacer,
    virtualizer.window.bottomSpacer,
  ])

  // Once a resident session slot has rendered its flow, keep its ChatFlow and
  // TurnNavigator subtrees mounted while hidden under `content-visibility: hidden`
  // so warm switches do 0 unmount / 0 mount and reuse laid-out DOM.
  const hasBeenActiveRef = useRef(active)
  if (active) hasBeenActiveRef.current = true
  const flowMounted = hasBeenActiveRef.current
  const progressiveMount = useContext(ChatProgressiveMountContext)
  const [chromeHydrated, setChromeHydrated] = useState(() => !progressiveMount || typeof requestAnimationFrame !== 'function')
  useEffect(() => {
    if (chromeHydrated || !flowMounted) return
    const frame = requestAnimationFrame(() => {
      startTransition(() => { setChromeHydrated(true) })
    })
    return () => { cancelAnimationFrame(frame) }
  }, [chromeHydrated, flowMounted])

  return (
    <div ref={frameRef} className={css.frame}>
      {active && openState === 'loading' && entries.length === 0 && (
        <div className={css.historyPending} role="status" aria-label={t('chat.loadingHistory')}>
          <StateDot state="ongoing" size={28} />
        </div>
      )}
      {active && historyFailure !== null && (
        <HistoryFailure
          key={`${sessionId}:${historyFailure.code}:${historyFailure.message}`}
          detail={`${historyFailure.message} (${historyFailure.code})`}
          compact={entries.length !== 0 || running || isOfflineOpenError(historyFailure)}
          retryHistory={retryHistory}
          t={t}
        />
      )}
      {active && (commands.findOpen || commands.selectAllOpen) && (
        <div className={overlayCss.overlayAnchor}>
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
        </div>
      )}
      {flowMounted && chromeHydrated && scroll.initialized && (
        <TurnNavigator
          items={railItems}
          activeTurn={scroll.activeTurn}
          busyTurn={scroll.busyTurn}
          active={active}
          onNavigate={navigate}
          onHiddenBlur={focusTranscript}
          t={t}
        />
      )}
      {flowMounted && chromeHydrated && <ChatAside renderSlot={renderSlot} />}
      <div className={css.root} data-chat-following-tail={scroll.followingTail ? '' : undefined}
        data-conversation-overscroll={active ? 'none' : undefined} data-conversation-scroll-anchor={active && scroll.followingTail ? 'none' : undefined}>
        <div ref={listRef} className={css.scroll} tabIndex={-1}>
          <div ref={scroll.columnRef} className={css.column} data-chat-flow=""
            data-chat-document-selected={commands.selectAllOpen ? 'true' : undefined}
            data-chat-motion={deferCompletedTurns && scroll.initialized
              && (running || motionTail || pendingInputs.length > 0) ? '' : undefined}>
            {flowMounted && !inheritedFolded && (hasMore || historyWasPartial) && (
              <div className={css.older} ref={scroll.historyEdgeRef} data-chat-history={historyLoadStatus}>
                <button type="button" disabled={!hasMore || loadingOlder} aria-busy={loadingOlder || undefined}
                  onClick={() => { scroll.loadEarlier() }}>
                  {([
                    ['more', t('chat.loadOlder')],
                    ['loading', t('chat.loadingOlder')],
                    ['processing', t('chat.processingOlder')],
                    ['error', t('chat.retryOlder')],
                    ['start', t('chat.historyStart')],
                  ] as const).map(([state, label]) => {
                    const current = !hasMore ? 'start' : loadingOlder ? 'loading'
                      : historyLoadStatus === 'error' ? 'error'
                        : scroll.historyInputHeld ? 'more'
                          : scroll.historyProcessing ? 'processing' : 'more'
                    return <span key={state} aria-hidden={state !== current}
                      className={state === current ? undefined : css.historyHidden}>{state === 'loading' && loadingOlder && <StateDot state="ongoing" size={14} />}{label}</span>
                  })}
                </button>
              </div>
            )}
            <MarkdownDelegateProvider
              getTriggerProps={getMarkdownTriggerProps}
              openFile={requestOpenFile}
              openExternalLink={openExternalLink}
              openImage={openImage}
              fileImages={fileImages}
              renderCode={renderCode}
            >
              {/* Tail-first hydration would leave a restored reading anchor out of the first layout. */}
              <ChatProgressiveMountContext.Provider value={progressiveMount && scroll.followingTail}>
                <TranscriptCommit viewport={scroll.viewport} sessionId={sessionId} active={active}>
                  {flowMounted && renderSlot('conversation.chat.flow', {
                    entries, virtualWindow, pendingInputs, lastInputTurn, deferCollapse,
                    cwd, openFile: requestOpenFile, inspectCall, inspectRequest, forkAt: projectOwned ? undefined : forkAt, loadImage,
                  }, { hookContext: flowContext })}
                </TranscriptCommit>
              </ChatProgressiveMountContext.Provider>
            </MarkdownDelegateProvider>
            <div ref={interactionSurfaceRef} className={css.textInteraction} data-text-interaction-surface=""
              aria-hidden={textInteraction.active === null}>
              {textInteraction.active !== null && renderSlot('conversation.chat.text-interaction', {
                trigger: textInteraction.active.trigger, readText: textInteraction.readText,
                dismiss: textInteraction.dismiss, clearSelection: textInteraction.clearSelection,
              }, { entryKey: textInteraction.active.id })}
            </div>
            {/* No pending placeholders: questions (ui-user-questions) and approvals
                (ApprovalPanel) both take over the composer, so a flow card would
                double-render the same wait. */}
          </div>
          {/* Fold room is reclaimed by viewport scroll, content-growth, and display-mode policies. */}
          <div className={css.turnSpacer} data-chat-turn-spacer aria-hidden="true" />
        </div>
      </div>
      {active && !scroll.followingTail && !scroll.atFloor && (
        <div className={css.toBottomSlot}>
          <button
            type="button"
            className={css.toBottom}
            aria-label={t('chat.toBottom')}
            onClick={scroll.returnToBottom}
          >
            <IconChevronDownOutlineRegular size={16} />
          </button>
        </div>
      )}
      {active && imagePreview !== null && renderSlot('conversation.image.preview', {
        ...imagePreview,
        onClose: closeImagePreview,
      })}
      {active && fileOpenError !== null && (
        <FileOpenErrorDialog
          message={fileOpenError.message}
          busy={fileOpenBusy}
          onClose={closeFileOpenError}
          onRetry={retryFileOpen}
          t={t}
        />
      )}
    </div>
  )
}

// A failed read stays actionable without competing with rendered history or a running turn.
function HistoryFailure({ detail, compact, retryHistory, t }: Pick<ChatViewSlotProps, 'retryHistory' | 't'> & {
  detail: string
  compact: boolean
}) {
  const detailId = useId()
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [reason, setReason] = useState(detail)
  const [expanded, setExpanded] = useState(false)
  if (dismissed) return null
  const retry = async (): Promise<void> => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    try {
      await retryHistory()
    } catch (error) {
      setReason(openFailureMessage(error, detail))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    if (expanded) setExpanded(false)
    else setDismissed(true)
  }
  let title = compact ? t('chat.historySyncPending') : t('chat.loadError')
  if (busy) title = t('chat.historyBusy')
  return (
    <div className={css.openErrorSlot}>
      <div
        className={compact ? css.slimNotice : css.openError}
        role={compact ? 'status' : 'alert'}
        aria-busy={busy}
        data-busy={busy ? 'true' : 'false'}
        data-dsh-feedback="error"
        onKeyDown={onKeyDown}
      >
        <div className={css.openErrorMain}>
          <span className={css.openErrorIcon} aria-hidden="true">
            {busy ? <StateDot state="ongoing" size={14} /> : <IconWarningOutlineRegular size={14} />}
          </span>
          <span className={css.openErrorTitle}>{title}</span>
          <div className={css.openErrorActions}>
            <button type="button" className={css.retryButton} disabled={busy} onClick={() => { void retry() }}>
              {busy
                ? <><StateDot state="ongoing" size={11} /><span>{t('chat.historyRetrying')}</span></>
                : t('retry')}
            </button>
            <button
              type="button"
              className={css.ghostButton}
              disabled={busy}
              aria-expanded={expanded}
              aria-controls={detailId}
              onClick={() => { setExpanded(value => !value) }}
            >
              {t('chat.historyDetails')}
            </button>
            <button
              type="button"
              className={css.closeButton}
              aria-label={t('close')}
              title={t('close')}
              onClick={() => { setDismissed(true) }}
            >
              <IconCloseOutlineRegular size={12} />
            </button>
          </div>
        </div>
        <div className={css.detailGrid} id={detailId} data-open={expanded ? 'true' : 'false'} aria-hidden={!expanded}>
          <div className={css.detailInner}>
            <div className={css.historyDetail}>{reason}</div>
          </div>
        </div>
      </div>
    </div>
  )
}

/** In-page Host open-path refusal: the wire reason plus a retry of the same path. */
function FileOpenErrorDialog({
  message, busy, onClose, onRetry, t,
}: {
  message: string
  busy: boolean
  onClose: () => void
  onRetry: () => void
  t: ChatViewSlotProps['t']
}) {
  return (
    <Modal
      open
      onClose={onClose}
      closeLabel={t('close')}
      title={t('fileOpen.title')}
      description={message}
      footer={(
        <>
          <Button variant="outline" className={css.modalAction} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" className={css.modalAction} loading={busy} onClick={onRetry}>{t('retry')}</Button>
        </>
      )}
    />
  )
}
