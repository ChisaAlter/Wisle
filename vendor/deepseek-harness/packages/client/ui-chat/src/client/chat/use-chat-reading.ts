/** Follow-tail ownership, saved-position restoration, and sampled reader movement. */
import { useLayoutEffect, useState } from 'react'
import type { ChatScrollPosition, ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatViewport, ViewportLanding, ViewportScroll } from './use-chat-viewport.ts'
import { useScrollFollow, type ScrollFollow } from './use-scroll-follow.ts'

const FOLLOW_THRESHOLD = 24
const SCROLL_SAMPLE_INTERVAL_MS = 500
/** Quiet time after the last resize before a restored position at the floor counts as following the tail. */
const RESTORE_SETTLE_MS = 150

/** Reading facts that affect Chat chrome and initial rail placement. */
export interface ChatReadingState {
  readonly initialized: boolean
  readonly followingTail: boolean
  readonly activeTurn: number | null
}

/** Settled reader position delivered to history-navigation policy. */
export interface ReadingSample {
  readonly position: ChatScrollPosition | null
  readonly movedByReader: boolean
  readonly followingTail: boolean
}

type PositionStore = ChatViewSlotProps['chatScroll']

/** Owns reading policy and its cancellable sampling work, without DOM access. */
export class ChatReading {
  private sampleTimer: number | null = null
  private probeFrame: number | null = null
  private settleTimer: number | null = null
  /** Floor when the current reader gesture began; its native animation aims here even if new rows move the floor. */
  private gestureFloor: number | null = null
  private sampled: ((sample: ReadingSample) => void) | null = null
  /** Saved position deferred until the host scrollport's ResizeObserver delivers natural layout before paint. */
  private deferredRestore: ChatScrollPosition | null = null
  /** Last settled non-tail position remembered in memory so resident session switches need 0 DOM reads. */
  private lastSavedPosition: ChatScrollPosition | null = null

  constructor(
    private readonly viewport: ChatViewport,
    private store: PositionStore,
    private state: ChatReadingState,
    private readonly onChange: (state: ChatReadingState) => void,
    private readonly follow: ScrollFollow,
  ) {}

  /**
   * Expose pending reader ownership to navigation and resize handlers.
   * @returns whether reader input still awaits interval or scrollend sampling.
   */
  get pending(): boolean { return this.sampleTimer !== null }
  /**
   * Expose the active follow policy.
   * @returns whether content growth retains bottom-follow ownership.
   */
  get followingTail(): boolean { return this.state.followingTail }

  /**
   * Adopt a new Session's scroll memory in place on a resident ChatView without remounting.
   */
  switchSession(store: PositionStore, initialTurn: number | null, opened: boolean): void {
    this.cancelPending()
    this.deferredRestore = null
    this.store = store
    const saved = store.read()
    this.lastSavedPosition = saved
    const followingTail = saved === null
    this.follow.reset()
    this.publish({ initialized: opened && followingTail, followingTail, activeTurn: saved?.anchorTurn ?? initialTurn })
  }

  /**
   * Persist the outgoing Session's position purely from in-memory reading state with zero DOM reads.
   * Used on resident session switches where React has already replaced the DOM with the incoming session.
   */
  rememberPositionFromMemory(): void {
    if (this.state.followingTail) {
      this.store.save(null)
    } else if (this.lastSavedPosition !== null) {
      this.store.save(this.lastSavedPosition)
    }
    this.cancelPending()
  }

  /** Defer anchor restoration to the pre-paint ResizeObserver callback to avoid forced reflow in useLayoutEffect. */
  scheduleRestore(position: ChatScrollPosition): void {
    this.deferredRestore = position
    this.publish({ ...this.state, followingTail: false })
  }

  /**
   * Adopt the committed Session's scroll memory.
   * @param store - scroll memory for the current Session.
   */
  setStore(store: PositionStore): void { this.store = store }

  /**
   * Connect history policy to settled reading observations.
   * @param sampled - receives settled reader positions.
   * @returns a disposer that disconnects only this listener.
   */
  connect(sampled: (sample: ReadingSample) => void): () => void {
    this.sampled = sampled
    return () => { if (this.sampled === sampled) this.sampled = null }
  }

  /** Cancel timers and animation frames and detach the sample listener. */
  dispose(): void {
    this.cancelPending()
    this.sampled = null
  }

  /** Save the outgoing view's actual position without moving it or publishing unmount-time state. */
  rememberPosition(): void {
    // A settled tail has no saved anchor. Don't force layout while React is
    // tearing down its siblings. A gesture can precede the first scroll event.
    if (this.state.followingTail && !this.pending && !this.viewport.hasReaderIntent) {
      this.store.save(null)
      return
    }
    if (this.deferredRestore !== null) {
      this.store.save(this.deferredRestore)
      return
    }
    // A settled reader position is already in memory. By the time an outgoing view on a shared scrollport
    // detaches, that scrollport can hold the incoming Session, whose geometry must not replace it.
    if (this.viewport.isSharedHost && !this.pending && !this.viewport.hasReaderIntent && this.lastSavedPosition !== null) {
      this.store.save(this.lastSavedPosition)
      return
    }
    const scroll = this.viewport.readScroll()
    if (scroll === null) return
    const following = this.follow.nearBottom(scroll.metrics)
      || (this.state.followingTail && (this.follow.animating || !scroll.movedByReader))
    const position = following ? null : this.viewport.capturePosition()
    if (following || position !== null) this.store.save(position)
    this.cancelPending()
  }

  /** Release bottom follow and pending sampling for an explicit navigation. */
  pauseFollowing(): void {
    this.cancelPending()
    this.publish({ ...this.state, followingTail: false })
  }

  /**
   * Land at the current floor and clear saved reader position.
   * @param behavior - immediate positioning, or one native animation when the reader's own input moved the tail.
   */
  followTail(behavior: 'instant' | 'smooth' = 'instant'): void {
    const landing = this.viewport.scrollToBottom(this.follow, behavior)
    if (landing === null) return
    this.cancelPending()
    this.commit(landing, true, this.viewport.latestTurn)
  }

  /**
   * Follow the tail on the active fold's animation clock.
   * @param input - whether the reader's own input requests the landing rather than a content change.
   * @returns whether a fold batch owns the tail movement instead of a separate scroll animation.
   */
  followInputFold(input: boolean): boolean {
    this.cancelPending()
    return this.viewport.followInputFold(this.follow, input)
  }

  /**
   * Let fold batches read follow intent and commit their tail landings.
   * @returns a disposer that disconnects this reading policy from the viewport.
   */
  bindFolds(): () => void {
    return this.viewport.bindReader({
      follow: this.follow,
      landedAtTail: (landing) => {
        this.cancelPending()
        this.commit(landing, true, this.viewport.latestTurn)
      },
      pending: () => this.pending,
    })
  }

  /** Stop a native follow animation where it is; the next sampled position decides follow intent. */
  interruptFollow(): void {
    this.viewport.interruptFollow(this.follow)
  }

  /**
   * Restore the Session's semantic position, or follow the tail when none is saved.
   * @param settled - whether the floor stopped moving, so a landing there means following the tail.
   */
  restore(settled = false): void {
    this.deferredRestore = null
    const saved = this.store.read()
    if (saved === null) { this.followTail(); return }
    const landing = this.viewport.restore(saved)
    if (landing === null) return
    this.cancelPending()
    const following = this.follow.nearBottom(landing.metrics)
    if (following && !settled && this.viewport.floorProvisional) {
      // Row heights and the composer reserve arrive over the next frames and move this floor; reaching it now is
      // not the reader's choice. Each resize retries the saved position until the geometry stays quiet.
      this.lastSavedPosition = saved
      this.scheduleRestore(saved)
      this.viewport.restoreHeld = true
      this.settleTimer = window.setTimeout(() => { this.restore(true) }, RESTORE_SETTLE_MS)
      return
    }
    this.commit(landing, following, following ? this.viewport.latestTurn : this.state.activeTurn, following)
    if (!this.state.followingTail && landing.position === null) {
      const position = this.viewport.capturePosition()
      if (position !== null) {
        this.lastSavedPosition = position
        this.store.save(position)
      }
    }
    this.refreshActiveTurn()
  }

  /**
   * Adopt a known landing without rediscovering its anchor.
   * @param landing - measured navigation result that replaces pending reader input.
   */
  acceptNavigation(landing: ViewportLanding): void {
    this.cancelPending()
    const following = this.follow.nearBottom(landing.metrics)
    this.commit(landing, following, landing.turn ?? (following ? this.viewport.latestTurn : this.state.activeTurn))
  }

  /**
   * Retain reading policy while history changes the anchor's geometry.
   * @param landing - compensated position that retains the current reading policy.
   */
  preservePosition(landing: ViewportLanding): void {
    this.cancelPending()
    this.commit(landing, this.state.followingTail, this.state.activeTurn)
  }

  /**
   * Handle pinned layout movement and reader arrivals at the floor immediately.
   * @param scroll - attributed scroll delivery; other reader movement remains pending until sampled.
   */
  readonly onScroll = (scroll: ViewportScroll): void => {
    // Native follow animation progress is not reader movement; scrollend settles it.
    if (this.follow.animating) return
    if (scroll.movedByReader) this.releaseRestore()
    else if (this.deferredRestore !== null) return
    if ((!scroll.movedByReader && this.state.followingTail)
      || (scroll.movedByReader && Math.abs(scroll.metrics.top - scroll.metrics.floor) < 1)) {
      this.followTail()
      this.sampled?.({ position: null, movedByReader: scroll.movedByReader, followingTail: true })
      return
    }
    if (scroll.movedByReader) this.gestureFloor ??= scroll.metrics.floor
    this.sampleTimer ??= window.setTimeout(this.flushSample, SCROLL_SAMPLE_INTERVAL_MS)
  }

  /**
   * Settle pending reader movement; only the outer scroller can finish its native follow animation.
   * @param outer - whether the event belongs to the outer scroller rather than a process body.
   */
  readonly onScrollEnd = (outer = true): void => {
    if (this.follow.animating) {
      if (!outer) return
      const scroll = this.viewport.readScroll()
      if (scroll === null) return
      if (this.follow.settle(scroll.metrics)) {
        this.followTail()
        return
      }
      this.viewport.acknowledge(scroll.metrics)
      this.publish({ ...this.state, followingTail: false })
      this.refreshActiveTurn()
      return
    }
    this.flushSample()
    if (!outer) return
    const gestureFloor = this.gestureFloor
    this.gestureFloor = null
    if (gestureFloor === null || !this.state.followingTail) return
    // The gesture reached the floor it aimed at, while rows measured on the way moved the floor further down.
    const metrics = this.viewport.readScroll()?.metrics
    if (metrics !== undefined && metrics.floor - gestureFloor >= 1 && metrics.floor - metrics.top >= 1) {
      this.resumeTail()
    }
  }

  /** Keep the saved position on the row the reader stopped at when late layout moved it. */
  onMeasured(): void {
    if (this.pending || this.state.followingTail || this.deferredRestore !== null || this.viewport.hasReaderIntent
      || this.lastSavedPosition === null) return
    const position = this.viewport.refreshPosition(this.lastSavedPosition)
    if (position === null) return
    this.lastSavedPosition = position
    this.store.save(position)
  }

  /** Reconcile a layout change without overriding unsampled reader input. */
  onResize(): void {
    if (this.pending) return
    if (this.deferredRestore !== null) {
      this.deferredRestore = null
      this.restore()
      return
    }
    if (this.state.followingTail) { this.followTail(); return }
    this.onMeasured()
    this.refreshActiveTurn()
  }

  /** Resolve the active turn from tail ownership or a coalesced reading-line probe. */
  refreshActiveTurn(): void {
    if (this.pending) return
    if (this.state.followingTail) {
      this.publish({ ...this.state, initialized: true, activeTurn: this.viewport.latestTurn })
      return
    }
    if (this.deferredRestore !== null) {
      this.publish({
        ...this.state,
        initialized: true,
        activeTurn: this.deferredRestore.anchorTurn ?? this.state.activeTurn,
      })
      return
    }
    if (this.probeFrame !== null) return
    if (typeof requestAnimationFrame !== 'function') this.probe()
    else this.probeFrame = requestAnimationFrame(this.probe)
  }

  private commit(
    landing: ViewportLanding, followingTail: boolean, activeTurn: number | null, initialized = true,
  ): void {
    if (followingTail) {
      this.lastSavedPosition = null
      this.store.save(null)
    } else if (landing.position !== null) {
      this.lastSavedPosition = landing.position
      this.store.save(landing.position)
    }
    this.publish({ initialized, followingTail, activeTurn })
  }

  private publish(state: ChatReadingState): void {
    this.follow.setFollowing(state.followingTail)
    if (state.initialized === this.state.initialized && state.followingTail === this.state.followingTail
      && state.activeTurn === this.state.activeTurn) return
    this.state = state
    this.onChange(state)
  }

  private releaseRestore(): void {
    this.deferredRestore = null
    this.viewport.restoreHeld = false
    if (this.settleTimer !== null) window.clearTimeout(this.settleTimer)
    this.settleTimer = null
  }

  private cancelPending(): void {
    this.releaseRestore()
    if (this.sampleTimer !== null) window.clearTimeout(this.sampleTimer)
    if (this.probeFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.probeFrame)
    this.sampleTimer = null
    this.probeFrame = null
  }

  private readonly probe = (): void => {
    this.probeFrame = null
    if (this.pending) return
    const scroll = this.viewport.readScroll()
    if (scroll === null) return
    const activeTurn = this.follow.nearBottom(scroll.metrics) ? this.viewport.latestTurn : this.viewport.readVisibleTurn(scroll.metrics)
    this.publish({ ...this.state, initialized: true, activeTurn })
  }

  /** Return to the tail; rows folding right now move it themselves, and a jump would cut across their animation. */
  private resumeTail(): void {
    if (!this.viewport.followInputFold(this.follow, false)) this.followTail()
  }

  private readonly flushSample = (): void => {
    if (!this.pending) return
    this.cancelPending()
    const scroll = this.viewport.readScroll()
    if (scroll === null) return
    const followingTail = this.follow.sample(scroll.metrics, scroll.movedByReader)
    let position: ChatScrollPosition | null = null
    if (!scroll.movedByReader && followingTail) this.resumeTail()
    else {
      position = followingTail ? null : this.viewport.capturePosition()
      this.viewport.acknowledge(scroll.metrics)
      if (followingTail || position !== null) {
        this.lastSavedPosition = position
        this.store.save(position)
      }
      const activeTurn = this.follow.nearBottom(scroll.metrics) ? this.viewport.latestTurn : this.viewport.readVisibleTurn(scroll.metrics)
      this.publish({ initialized: true, followingTail, activeTurn })
    }
    this.sampled?.({ position, movedByReader: scroll.movedByReader, followingTail })
  }
}

/**
 * Retain reading policy and expose only changes in visible reading state.
 * @param viewport - turn-aware DOM operations.
 * @param store - Session-owned semantic scroll memory.
 * @param initialTurn - latest loaded turn before the first landing.
 * @param opened - a warm initial window already owns the latest turn.
 * @returns the reading owner and its React-visible state.
 */
export function useChatReading(
  viewport: ChatViewport, store: PositionStore, initialTurn: number | null, opened: boolean,
): { reading: ChatReading; state: ChatReadingState } {
  const [state, setState] = useState<ChatReadingState>(() => {
    const followingTail = store.read() === null
    return { initialized: opened && followingTail, followingTail, activeTurn: initialTurn }
  })
  const follow = useScrollFollow(state.followingTail, FOLLOW_THRESHOLD + 1)
  const [reading] = useState(() => new ChatReading(viewport, store, state, setState, follow))
  useLayoutEffect(() => { reading.setStore(store) }, [reading, store])
  useLayoutEffect(() => reading.bindFolds(), [reading])
  useLayoutEffect(() => () => { reading.dispose() }, [reading])
  return { reading, state }
}
