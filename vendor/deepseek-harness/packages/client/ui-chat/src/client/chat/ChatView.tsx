// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Each row subscribes to one stable node key.

import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type {
  NodeKey, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import {
  Button, FenceCodeBlock, IconChevronDownOutlineRegular, MarkdownDelegateProvider, Modal, StateDot, Toast,
  type MarkdownDelegateFenceInfo, type MarkdownMenuTarget,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MarkdownPreviewImage } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isAtOrOutside } from '../contract/group-tree.ts'
import type { ChatFlowHookContext, ChatViewSlotProps, OpenFileOptions, ReleasedPage } from '../contract/slots.ts'
import type { ChatSnapshot, TurnNavigationItem } from '../contract/snapshot.ts'
import { markdownLabels } from '../markdown-labels.ts'
import { TurnNavigator } from './TurnNavigator.tsx'
import { ChatAside } from './ChatAside.tsx'
import { mergeTurnRailItems } from './turn-rail-items.ts'
import { useTextInteraction } from './text-interaction.ts'
import { useChatScroll } from './use-chat-scroll.ts'
import { revealHistoryTurn } from './chat-cold-rows.ts'
import { fileMediaUrl, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import css from './ChatView.module.css'

/** Host/OS refusal text for the file-open dialog; empty throws keep a locale fallback. */
function openFailureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? fallback : message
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

// A loaded page can span dozens of screens. Mount the newest whole turns first;
// prepend older seats between paints without changing the Session's page, slot
// ownership, or the keys of mounted rows. Only the opening page is staged.
const OPENING_TURNS = 2
const PREPEND_TURNS = 4

interface OpeningAnchor {
  readonly row: HTMLElement | null
  readonly top: number
  readonly fromBottom: number
}

function captureOpeningAnchor(scroller: HTMLElement | null, column: HTMLElement | null): OpeningAnchor | null {
  if (scroller === null) return null
  const viewportTop = scroller.getBoundingClientRect().top
  let row: HTMLElement | null = null
  let top = 0
  if (column !== null) {
    for (const candidate of column.querySelectorAll<HTMLElement>('[data-chat-flow-key]:not([hidden]):not([hidden] *)')) {
      const rect = candidate.getBoundingClientRect()
      if (rect.height > 0 && rect.bottom > viewportTop) {
        row = candidate
        top = rect.top
        break
      }
    }
  }
  return { row, top, fromBottom: scroller.scrollHeight - scroller.scrollTop }
}

function compensateOpeningPrepend(scroller: HTMLElement | null, anchor: OpeningAnchor | null): void {
  if (scroller === null || anchor === null) return
  if (anchor.row !== null && anchor.row.isConnected) {
    const shift = anchor.row.getBoundingClientRect().top - anchor.top
    if (Math.abs(shift) > 0.5) scroller.scrollTop = Math.max(0, scroller.scrollTop + shift)
    return
  }
  const target = Math.max(0, scroller.scrollHeight - anchor.fromBottom)
  if (Math.abs(target - scroller.scrollTop) > 0.5) scroller.scrollTop = target
}

function useOpeningRows(entries: readonly RenderEntry[], turns: readonly TurnNavigationItem[],
  open: boolean, atTail: boolean, scroll: ReturnType<typeof useChatScroll>) {
  const complete = useRef(false)
  const [count, setCount] = useState(OPENING_TURNS)
  const first = turns.at(-count)?.anchorKey
  const start = !complete.current && atTail && turns.length > Math.max(count, PREPEND_TURNS) && first !== undefined
    ? entries.findIndex(entry => entry.kind === 'node' && entry.key === first) : 0
  const staged = start > 0
  const rows = useMemo(() => staged ? entries.slice(start) : entries, [entries, staged, start])
  const { listRef, columnRef, isReaderActive } = scroll
  const pendingAnchorRef = useRef<OpeningAnchor | null>(null)
  const previousStartRef = useRef(start)

  // When a staged prepend commits while the reader is inside the 500 ms scroll
  // sample window (where onResize skips), keep the visual anchor still.
  useLayoutEffect(() => {
    const previousStart = previousStartRef.current
    previousStartRef.current = start
    const pending = pendingAnchorRef.current
    pendingAnchorRef.current = null
    if (pending === null || start >= previousStart) return
    const scroller = listRef.current?.closest<HTMLElement>('[data-conversation-scroll]') ?? listRef.current
    if (isReaderActive()) compensateOpeningPrepend(scroller, pending)
  }, [start, listRef, isReaderActive])

  useLayoutEffect(() => {
    if (!open || entries.length === 0 || complete.current) return
    if (!staged) {
      complete.current = true
      return
    }
    // Yield the first paint and the first keystroke to the active session.
    // A transition started in rAF itself can otherwise run before that paint.
    let task: number | undefined
    const frame = requestAnimationFrame(() => {
      task = window.setTimeout(() => {
        const scroller = listRef.current?.closest<HTMLElement>('[data-conversation-scroll]') ?? listRef.current
        pendingAnchorRef.current = captureOpeningAnchor(scroller, columnRef.current)
        startTransition(() => { setCount(current => current < PREPEND_TURNS ? PREPEND_TURNS : current + PREPEND_TURNS) })
      }, 0)
    })
    return () => {
      cancelAnimationFrame(frame)
      if (task !== undefined) window.clearTimeout(task)
    }
  }, [open, count, staged, entries.length, listRef, columnRef])

  // An explicit jump, find or history request needs every loaded anchor now.
  const reveal = useCallback(() => {
    if (staged) flushSync(() => { setCount(Infinity) })
  }, [staged])

  const revealPreservingAnchor = useCallback(() => {
    if (!staged) return
    const scroller = listRef.current?.closest<HTMLElement>('[data-conversation-scroll]') ?? listRef.current
    const anchor = captureOpeningAnchor(scroller, columnRef.current)
    pendingAnchorRef.current = null
    flushSync(() => { setCount(Infinity) })
    compensateOpeningPrepend(scroller, anchor)
  }, [staged, listRef, columnRef])

  useLayoutEffect(() => {
    if (!staged) return
    // Reveal the full range on upward scroll / find / select-all while keeping
    // the reader's current visual anchor instead of snapping back to the floor.
    const scroller = listRef.current?.closest<HTMLElement>('[data-conversation-scroll]') ?? listRef.current
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) revealPreservingAnchor()
    }
    const onTouchMove = () => { revealPreservingAnchor() }
    const key = (event: KeyboardEvent) => {
      const command = (event.ctrlKey || event.metaKey) && !event.altKey
      if (command && event.key.toLowerCase() === 'f') { revealPreservingAnchor(); return }
      if (!(event.target instanceof Element) || event.target.closest('input,textarea,[contenteditable="true"]')) return
      if (event.target !== document.body && !scroller?.contains(event.target)) return
      if (event.key === 'Home') { reveal(); return }
      if ((command && event.key.toLowerCase() === 'a') || event.key === 'PageUp' || event.key === 'ArrowUp') {
        revealPreservingAnchor()
      }
    }
    document.addEventListener('keydown', key, true)
    scroller?.addEventListener('wheel', onWheel, { passive: true })
    scroller?.addEventListener('touchmove', onTouchMove, { passive: true })
    return () => {
      document.removeEventListener('keydown', key, true)
      scroller?.removeEventListener('wheel', onWheel)
      scroller?.removeEventListener('touchmove', onTouchMove)
    }
  }, [staged, reveal, revealPreservingAnchor, listRef])
  return { rows, reveal }
}

/**
 * The chat view slot entry: pure component over the composed props; each
 * ordered business Node crosses the keyed renderer seat.
 */
export function ChatView({
  useSession, useChat, useConversation, useSessions, renderSlot,
  sessionId, openFile, openExternalLink, resolveFilePath, useContextMenu,
  loadOlder, consumeOlder, loadThrough, loadImage, inspectCall, inspectRequest, chatScroll, forkAt,
  usePresentation, useProjection, useInteractionIds, dispatchInteraction, t, fileDrag,
}: ChatViewSlotProps) {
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
  const entries = useMemo<readonly RenderEntry[]>(() => groupedEntries
    ?? order.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedEntries, order])
  const nodeStore = useChat(s => s.nodes)
  // A folded Conversation withholds inherited history: the Chat requests no older pages and shows no history control.
  const inheritedFolded = useConversation(snapshot => snapshot.inheritedHistoryFolded === true)
  const hasMore = useSession(s => s.hasMore) && !inheritedFolded
  const deferCompletedTurns = usePresentation(policy => policy.collapseTiming === 'next-input')
  const transcriptView = usePresentation(policy => policy.mode)
  const foldedReplies = usePresentation(policy => policy.foldedReplies)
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
  const [historyError, setHistoryError] = useState<string | null>(null)
  useEffect(() => {
    setHistoryError(openState === 'error' && openError !== null && openError.code !== 'peer/offline'
      ? t('chat.loadError', { message: openError.message, code: openError.code }) : null)
  }, [openState, openError, sessionId, t])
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
  // Reuse only measurements from the same reading position and layout mode.
  const [pageMemory] = useState(() => {
    const saved = chatScroll.read()
    const recent = chatScroll.pages?.get(sessionId)
    const reusable = recent !== undefined && recent.position === saved
      && (recent.mode === undefined || recent.mode === layoutMode)
    return {
      turn: saved === null ? Infinity : saved.history?.turn,
      signature: reusable ? recent.signature : undefined,
      pages: new Map<number, ReleasedPage>(reusable ? recent.pages : undefined),
    }
  })
  const onColdLayoutInvalidated = useCallback((nextSignature: string) => {
    pageMemory.pages.clear()
    pageMemory.signature = nextSignature
  }, [pageMemory])
  const scroll = useChatScroll({
    isOpen: openState === 'open',
    order, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, chatScroll,
    loadOlder, consumeOlder, loadThrough, deferCompletedTurns,
    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === 'user',
    steeringId,
    submissionId: visibleSubmissions.at(-1)?.requestId ?? null,
    submissionSteers: visibleSubmissions.at(-1)?.placement === 'steering',
    loadedTurns: turnNavigationItems,
    transcriptView,
    layoutMode,
    coldLayoutSignature: pageMemory.signature,
    onColdLayoutInvalidated,
  })
  const { rows, reveal } = useOpeningRows(entries, turnNavigationItems, openState === 'open',
    scroll.followingTail && !running && pendingInputs.length === 0 && !loadingOlder, scroll)
  useLayoutEffect(() => {
    const currentSignature = scroll.layoutSignature()
    if (currentSignature !== null) {
      if (pageMemory.signature !== undefined && pageMemory.signature !== currentSignature) {
        pageMemory.pages.clear()
        pageMemory.signature = currentSignature
        scroll.invalidateColdLayout()
      } else {
        pageMemory.signature = currentSignature
      }
    }
    const cache = chatScroll.pages
    if (cache === undefined) return
    cache.delete(sessionId)
    return () => {
      const saved = chatScroll.read()
      if ((saved !== null && saved.history === undefined) || pageMemory.pages.size === 0) return
      if (cache.size >= 2) cache.delete(cache.keys().next().value!)
      cache.set(sessionId, {
        position: saved,
        ...(pageMemory.signature === undefined ? {} : { signature: pageMemory.signature }),
        mode: layoutMode,
        pages: pageMemory.pages,
      })
    }
  }, [chatScroll, pageMemory, sessionId, layoutMode, scroll.layoutSignature, scroll.invalidateColdLayout])
  const navigate = useCallback<typeof scroll.navigateToTurn>(item => {
    reveal()
    if (item.anchor.kind === 'loaded') revealHistoryTurn(scroll.columnRef.current, item.turn)
    scroll.navigateToTurn(item)
  }, [reveal, scroll.columnRef, scroll.navigateToTurn])
  const { listRef } = scroll
  const focusTranscript = useCallback(() => { listRef.current?.focus({ preventScroll: true }) }, [listRef])
  const interactionSurfaceRef = useRef<HTMLDivElement>(null)
  const interactionIds = useInteractionIds(ids => ids)
  const textInteraction = useTextInteraction(scroll.columnRef, interactionSurfaceRef, dispatchInteraction, interactionIds)
  const flowContext = useMemo<ChatFlowHookContext>(() => ({ motion: scroll.motion }), [scroll.motion])
  useLayoutEffect(() => {
    const list = scroll.listRef.current
    const scroller = list?.closest<HTMLElement>('[data-conversation-scroll]') ?? null
    if (list === null || scroller === null) return
    const syncReserve = (): void => {
      const value = scroller.style.getPropertyValue('--dsh-composer-reserve')
      if (value === list.style.getPropertyValue('--dsh-chat-composer-reserve')) return
      if (value === '') list.style.removeProperty('--dsh-chat-composer-reserve')
      else list.style.setProperty('--dsh-chat-composer-reserve', value)
    }
    syncReserve()
    if (typeof MutationObserver === 'undefined') {
      return () => { list.style.removeProperty('--dsh-chat-composer-reserve') }
    }
    const observer = new MutationObserver(syncReserve)
    observer.observe(scroller, { attributes: true, attributeFilter: ['style'] })
    return () => {
      observer.disconnect()
      list.style.removeProperty('--dsh-chat-composer-reserve')
    }
  }, [scroll.listRef])

  return (
    <div className={css.frame}>
      {openState === 'loading' && <div className={css.historyPending} role="status" aria-label={t('chat.loadingHistory')}><StateDot state="ongoing" size={28} /></div>}
      {historyError !== null && <Toast key={historyError} tone="error" text={historyError} holdMs={null} dismissLabel={t('close')} onDone={() => { setHistoryError(null) }} />}
      {scroll.initialized && (
        <TurnNavigator
          items={railItems}
          activeTurn={scroll.activeTurn}
          busyTurn={scroll.busyTurn}
          onNavigate={navigate}
          onHiddenBlur={focusTranscript}
          t={t}
        />
      )}
      <ChatAside renderSlot={renderSlot} />
      <div className={css.root} data-chat-following-tail={scroll.followingTail ? '' : undefined}
        data-conversation-overscroll="none" data-conversation-scroll-anchor={scroll.followingTail ? 'none' : undefined}>
        <div ref={listRef} className={css.scroll} tabIndex={-1}>
          <div ref={scroll.columnRef} className={css.column} data-chat-flow=""
            data-chat-motion={deferCompletedTurns && scroll.initialized
              && (running || motionTail || pendingInputs.length > 0) ? '' : undefined}>
            {!inheritedFolded && (hasMore || historyWasPartial) && (
              <div className={css.older} ref={scroll.historyEdgeRef} data-chat-history={historyLoadStatus}>
                <button type="button" disabled={!hasMore || loadingOlder} aria-busy={loadingOlder || undefined}
                  onClick={() => { reveal(); scroll.loadEarlier() }}>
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
              {renderSlot('conversation.chat.flow', {
                entries: rows, pendingInputs, lastInputTurn, deferCollapse, pageMemory,
                cwd, openFile: requestOpenFile, inspectCall, inspectRequest, forkAt: projectOwned ? undefined : forkAt, loadImage,
              }, { hookContext: flowContext })}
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
      {!scroll.followingTail && (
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
      {imagePreview !== null && renderSlot('conversation.image.preview', {
        ...imagePreview,
        onClose: closeImagePreview,
      })}
      {fileOpenError !== null && (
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
