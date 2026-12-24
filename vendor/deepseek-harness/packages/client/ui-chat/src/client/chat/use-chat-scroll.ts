/** Composes viewport operations, reading policy, and history navigation for Chat. */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { TranscriptViewMode } from '../../chat-settings.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import { useChatNavigation, type ChatNavigation, type ChatNavigationInput } from './use-chat-navigation.ts'
import { useChatReading, type ChatReadingState } from './use-chat-reading.ts'
import { useChatViewport, type ChatViewport } from './use-chat-viewport.ts'
import type { FlowMotionRows } from './flow-motion.ts'

/** Committed content and Session operations used to reconcile scroll ownership. */
export interface ChatScrollInput extends ChatNavigationInput {
  readonly sessionId?: string | undefined
  /** False while parked inside a hidden resident LRU slot. */
  readonly active?: boolean | undefined
  readonly chatScroll: ChatViewSlotProps['chatScroll']
  readonly order: readonly string[]
  readonly lastKey: string | null
  readonly lastIsUser: boolean
  readonly steeringId: string | null
  readonly submissionId: string | null
  /** The latest visible submission steers the running Turn instead of opening a new one. */
  readonly submissionSteers: boolean
  readonly running: boolean
  /** Enable the browser-local delayed-fold experiment and its input reveal animation. */
  readonly deferCompletedTurns: boolean
  /** A changed work-details preference resets fold reservations after the layout settles. */
  readonly transcriptView: TranscriptViewMode
  readonly loadedTurns: ReturnType<ChatSnapshot['navigation']['items']>
}

interface ChatScrollState extends ChatReadingState {
  readonly viewport: ChatViewport
  readonly listRef: RefObject<HTMLDivElement | null>
  readonly columnRef: RefObject<HTMLDivElement | null>
  readonly busyTurn: number | null
  readonly navigateToTurn: ChatNavigation['navigateToTurn']
  readonly loadEarlier: ChatNavigation['loadEarlier']
  readonly historyInputHeld: boolean
  readonly historyProcessing: boolean
  readonly historyPending: boolean
  readonly historyEdgeRef: (element: HTMLDivElement | null) => void
  readonly returnToBottom: () => void
  readonly isReaderActive: () => boolean
  readonly motion: FlowMotionRows
}

/**
 * Coordinate scroll policy after Chat content commits. Initial history must be available
 * before automatic scroll or resize handling can initialize reading state and fold motion.
 * New submitted input supersedes pending reader sampling.
 * @param input - current Chat content, scroll memory, and history operations.
 * @returns element refs, visible reading state, and navigation callbacks.
 */
export function useChatScroll(input: ChatScrollInput): ChatScrollState {
  const {
    sessionId, active = true, isOpen, order, firstSeq, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running,
    deferCompletedTurns, loadedTurns, chatScroll, hasMore, loadingOlder, historyLoadStatus,
    loadOlder, consumeOlder, loadThrough, transcriptView,
  } = input
  const { viewport, listRef, columnRef } = useChatViewport()
  const [historyInputHeld, setHistoryInputHeld] = useState(false)
  const { reading, state } = useChatReading(viewport, chatScroll, loadedTurns.at(-1)?.turn ?? null, isOpen)
  const navigationInput = useMemo(() => ({
    firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough,
  }), [firstSeq, loadingOlder, hasMore, historyLoadStatus, isOpen, loadOlder, consumeOlder, loadThrough])
  const { navigation, busyTurn, historyPending, historyProcessing } = useChatNavigation(viewport, reading, navigationInput)
  const content = useRef<{
    input: ChatScrollInput
    applied: ChatScrollInput | null
    opened: boolean
    sessionId: string | undefined
    switchedSession: boolean
  }>({
    input, applied: null, opened: false, sessionId, switchedSession: false,
  })
  // Capture the deactivated window head before inactive renders can advance firstSeq.
  const latestFirstSeqRef = useRef(firstSeq)
  latestFirstSeqRef.current = firstSeq
  const parkedFirstSeqRef = useRef<{ readonly value: ChatScrollInput['firstSeq'] } | null>(null)
  // A fold batch owns layout and scrolling until it lands: at the tail for own input or a following
  // reader, otherwise with the reader's content still. Growth consumes any room the landing installed.
  const cancelPendingFollow = useCallback(() => { viewport.motion.cancelInput() }, [viewport])

  const processContent = useCallback(() => {
    const current = content.current.input
    if (!current.isOpen && !content.current.opened) return
    const previous = content.current.applied
    const steeringInput = current.steeringId !== null && current.steeringId !== previous?.steeringId
      && current.steeringId !== previous?.submissionId
    const submissionInput = current.submissionId !== null && current.submissionId !== previous?.submissionId
      && current.submissionId !== previous?.steeringId
    const ownInput = (current.lastIsUser && current.lastKey !== previous?.lastKey) || steeringInput || submissionInput
    if (reading.pending && !ownInput) return
    content.current.applied = current
    if (current.isOpen && !content.current.opened) {
      content.current.opened = true
      const wasSessionSwitch = content.current.switchedSession
      content.current.switchedSession = false
      navigation.reset()
      // A cold reopen can contain only the last 24 turns. Applying an old
      // pixel offset there would clamp it to the floor and erase the anchor.
      const saved = current.chatScroll.read()
      if (saved?.history !== undefined && current.hasMore
        && saved.history.turn < (current.loadedTurns[0]?.turn ?? Infinity)) {
        navigation.restoreHistory(saved)
        return
      }
      // On a shared host scrollport, defer layout-dependent scroll writes to the post-layout
      // ResizeObserver (or single pre-paint rAF fallback) so opening a cold session or switching
      // sessions on ResidentChatView never forces synchronous reflow inside useLayoutEffect.
      if (viewport.isSharedHost && (reading.followingTail || wasSessionSwitch)) {
        viewport.deferInitialLayout()
        if (saved !== null) reading.scheduleRestore(saved)
        reading.refreshActiveTurn()
        return
      }
      reading.restore()
      return
    }
    if (ownInput) {
      navigation.cancel()
      if (current.deferCompletedTurns && reading.followInputFold(true)) return
      // Steering lands at once: the running Turn keeps streaming above its echo, and that growth would push
      // the echo down under a native animation.
      const steering = steeringInput || (submissionInput && current.submissionSteers)
      reading.followTail(current.deferCompletedTurns && !steering ? 'smooth' : 'instant')
      return
    }
    if (navigation.contentCommitted()) {
      navigation.reconcile()
      return
    }
    const tipChanged = previous === null || current.isOpen !== previous.isOpen
      || current.firstSeq !== previous.firstSeq || current.lastKey !== previous.lastKey
      || current.order.length !== previous.order.length || current.running !== previous.running
      || current.steeringId !== previous.steeringId || current.submissionId !== previous.submissionId
    if (tipChanged && reading.followingTail) {
      navigation.cancel()
      if (viewport.awaitingFirstSize) {
        reading.refreshActiveTurn()
        return
      }
      if (current.deferCompletedTurns && reading.followInputFold(false)) return
      reading.followTail()
    } else navigation.reconcile()
  }, [reading, navigation, viewport])

  useLayoutEffect(() => {
    const disconnectViewport = viewport.connect({
      beforeDetach: () => {
        // A deactivated slot already saved from memory; the shared scroller now belongs elsewhere.
        if (content.current.input.active === false) return
        if (content.current.opened && !navigation.awaitingRestore) reading.rememberPosition()
      },
      scroll: (event) => {
        if (!content.current.opened) return
        if (!event.movedByReader && viewport.motion.foldActive()) return
        reading.onScroll(event)
      },
      scrollEnd: (outer) => {
        reading.onScrollEnd(outer)
        navigation.requestHistoryCheck()
      },
      interact: () => { navigation.readerInteracted() },
      history: () => {
        setHistoryInputHeld(viewport.historyInputHeld)
        if (content.current.opened) navigation.requestHistoryCheck()
      },
      intent: () => {
        if (navigation.awaitingRestore) navigation.readerInteracted()
        cancelPendingFollow()
        reading.interruptFollow()
      },
      measured: () => {
        if (content.current.opened && !navigation.awaitingRestore) reading.onMeasured()
      },
      resize: () => {
        if (!content.current.opened) return
        navigation.requestHistoryCheck()
        if (navigation.contentCommitted()) {
          navigation.reconcile()
          return
        }
        if (!content.current.input.deferCompletedTurns || !viewport.motion.foldActive()) reading.onResize()
        navigation.reconcile()
      },
    })
    const disconnectReading = reading.connect((sample) => {
      navigation.readerSampled(sample)
      processContent()
      navigation.requestHistoryCheck()
    })
    return () => {
      disconnectViewport()
      disconnectReading()
      content.current.opened = false
      content.current.applied = null
    }
  }, [viewport, reading, navigation, processContent, cancelPendingFollow])

  useLayoutEffect(() => {
    let restoreParked = true
    if (!active) {
      parkedFirstSeqRef.current = { value: latestFirstSeqRef.current }
      if (content.current.opened && !navigation.awaitingRestore) {
        reading.rememberPositionFromMemory()
      }
    } else if (parkedFirstSeqRef.current !== null) {
      const parkedFirstSeq = parkedFirstSeqRef.current.value
      parkedFirstSeqRef.current = null
      const saved = content.current.input.chatScroll.read()
      if (saved !== null && content.current.opened && !reading.followingTail
        && latestFirstSeqRef.current !== parkedFirstSeq) {
        // History was trimmed while parked: reopen cold so the saved history/anchor restores.
        content.current.opened = false
        content.current.applied = null
        content.current.switchedSession = true
        restoreParked = false
      }
    }
    viewport.setActive(active, reading.followingTail, restoreParked)
  }, [active, viewport, reading, navigation])

  useLayoutEffect(() => {
    const previous = content.current.input
    const sessionChanged = content.current.sessionId !== sessionId
    if (sessionChanged) {
      // Resident ChatView has already committed the incoming session's DOM; save outgoing
      // memory purely from cached reading state with zero DOM layout reads.
      if (content.current.opened && !navigation.awaitingRestore) reading.rememberPositionFromMemory()
      content.current.sessionId = sessionId
      content.current.opened = false
      content.current.applied = null
      content.current.switchedSession = true
      viewport.resetForSession()
      navigation.reset()
      reading.switchSession(chatScroll, loadedTurns.at(-1)?.turn ?? null, isOpen)
    }
    content.current.input = {
      sessionId, active, order, lastKey, lastIsUser, steeringId, submissionId, submissionSteers, running, loadedTurns,
      chatScroll, deferCompletedTurns, transcriptView, ...navigationInput,
    }
    if (!active) {
      viewport.updateTurns(loadedTurns)
      return
    }
    if (!deferCompletedTurns) {
      cancelPendingFollow()
      reading.interruptFollow()
    }
    viewport.updateTurns(loadedTurns)
    viewport.settleVirtualPrepend()
    const layoutChanged = sessionChanged || previous.order !== order || previous.isOpen !== isOpen
    const historyConsumed = !sessionChanged && previous.historyLoadStatus === 'pendingConsumption' && historyLoadStatus === 'idle'
    if (!isOpen || historyLoadStatus === 'error') viewport.cancelHistoryPrepend()
    else if (layoutChanged || historyConsumed) {
      const landing = viewport.finishHistoryPrepend()
      if (landing !== null) reading.preservePosition(landing)
    }
    if (layoutChanged) viewport.invalidate()
    if (!viewport.awaitingFirstSize) viewport.reclaimBelow()
    processContent()
    if (layoutChanged && content.current.opened) reading.refreshActiveTurn()
    if (content.current.opened && !sessionChanged && !viewport.awaitingFirstSize) navigation.requestHistoryCheck()
  }, [
    viewport, reading, navigation, processContent, navigationInput, sessionId, active, isOpen, order, lastKey, lastIsUser,
    steeringId, submissionId, submissionSteers, running, loadedTurns, chatScroll, deferCompletedTurns, transcriptView,
    cancelPendingFollow,
  ])

  const previousView = useRef(transcriptView)
  useLayoutEffect(() => {
    if (previousView.current === transcriptView) return
    previousView.current = transcriptView
    cancelPendingFollow()
    reading.interruptFollow()
    return viewport.motion.onFoldIdle(() => {
      viewport.resetBelow()
      if (content.current.opened) reading.onResize()
    })
  }, [transcriptView, viewport, reading, cancelPendingFollow])

  const returnToBottom = useCallback(() => {
    cancelPendingFollow()
    navigation.cancel()
    reading.followTail()
  }, [navigation, reading, cancelPendingFollow])

  const isReaderActive = useCallback(() => reading.pending || viewport.hasReaderIntent, [reading, viewport])

  return {
    viewport, listRef, columnRef, ...state, busyTurn, motion: viewport.motion,
    navigateToTurn: navigation.navigateToTurn,
    loadEarlier: navigation.loadEarlier,
    historyPending,
    historyProcessing,
    historyInputHeld,
    historyEdgeRef: viewport.setHistoryEdge,
    returnToBottom,
    isReaderActive,
  }
}
