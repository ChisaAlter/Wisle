/**
 * Shell frame, registered into the built-in 'root' slot (the web shell renders
 * only 'root'). Owns the sidebar, conversation, and single full-height rightbar
 * tracks; the legacy surfaces track stays at zero. Also owns the conversation
 * titlebar row and the conversation-
 * column terminal drawer, the single 48px caption drag band (columns 1–end,
 * first child so columns paint above it), the titlebar trailing cluster (in
 * that row, ending before the open rightbar), the phone overlay band
 * (portrait below PHONE_MAX), landscape sidebar (rotate keeps the column in
 * the grid), the drag handles (pointer capture + rAF throttle), the concession
 * chain (columns.ts), and the child-slot render decisions: the sidebar slot
 * renders HERE with live parameters from the concession solve, the root-scoped
 * main slot selects the Conversation or a global panel, and the session-aware
 * occupants render in fixed column positions; strict entries gate themselves
 * on current-session availability while session-maybe entries retain identity.
 * Every column occupant owns its Session binding and reports the geometry it
 * needs: the right column is a track, not a box — its occupant draws its panel
 * anchored to the frame's right edge at the resolved normal width and reports
 * shown/track/fullscreen through `ctx.layout`, while fullscreen keeps the
 * reported track but hides the outer resize handle.
 * Pure component: everything arrives through the framework shares — zero
 * cordis or framework imports, zero self-made hooks.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { minimalModeActive } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  computeColumns, PHONE_DRAWER, PHONE_MAX, RIGHTBAR_DEFAULT_RATIO, TERMINAL_DRAWER_MIN,
  SIDEBAR_AUTO_COLLAPSE, SIDEBAR_COLLAPSED, SIDEBAR_DEFAULT, SIDEBAR_MIN,
} from './columns.ts'
import { DocumentTitle } from './DocumentTitle.tsx'
import type { createLayoutStore } from './stores.ts'
import { resolveTitlebarDensity, titlebarConversationReserve, TITLEBAR_PENDING_ROOM_ATTR } from './titlebar-density.ts'
import css from './AppFrame.module.css'

/** Root-injected actions and browser posture wired by ui-layout's apply(). */
export interface AppFrameInjected {
  hooks: {
    foldedLandscape: HostObservable<boolean>
    /** Whether a plugin occupies the `sidebar` slot; an unoccupied frame reserves no sidebar column. */
    sidebarOccupied: HostObservable<boolean>
  }
  /** Toggle the sole right panel owner (ui-sidebar-right). */
  toggleRightbar?: (() => void) | undefined
  /** Render titlebar entries in the active conversation's header. */
  bindDesktopTrailingRenderer?: ((renderer: ((only?: string) => ReactNode) | null) => void) | undefined
}

/** Full composed props: runtime share + child-slot render share + store share + root inject share. */
export type AppFrameProps =
  & PropsRuntime<'root'>
  & PropsRenderSlots<'sidebar' | 'main' | 'rightbar' | 'surfaces' | 'shell.bottom' | 'shell.overlay' | 'shell.leading' | 'shell.titlebar.trailing' | 'shell.titlebar.tabs' | 'shell.terminalDrawer'>
  & PropsStore<ReturnType<typeof createLayoutStore>>
  & PropsLocale<'layout'>
  & InjectFace<AppFrameInjected>

/** Center column grid item (session-body building block). */
function CenterColumn(props: { children?: ReactNode }) {
  return <div className={css.centerCol} data-dsh-frame-region="center">{props.children}</div>
}

/** Subscribe to the main key without subscribing the column frame to each panel id. */
function MainPanel({ usePanelInfo, renderSlot }: Pick<PropsRuntime<'root'>, 'usePanelInfo'> & PropsRenderSlots<'main'>) {
  const panelId = usePanelInfo(info => info.activePanelId)
  const entryKey = panelId ?? 'conversation'
  const panel = renderSlot('main', {}, { entryKey })
  // Only the Conversation owns the shared titlebar row through the centerCol
  // subgrid; every other panel gets the content row (see .mainPanel).
  if (entryKey === 'conversation') return panel
  return <div className={css.mainPanel} data-main-panel>{panel}</div>
}

/**
 * Right column grid item; width 0 keeps the subtree mounted (never unmount on
 * close). The column never clips: its occupant anchors a fixed-width panel to
 * the column's right edge, which never moves, so it can hang over the centre
 * when there is no track (AppFrame.module.css `.detailsCol`).
 */
function RightbarColumn(props: { children?: ReactNode }) {
  return <div className={css.detailsCol} data-rightbar-col data-dsh-frame-region="rightbar">{props.children}</div>
}

/** Terminal drawer under the conversation column; height 0 keeps the subtree mounted. */
function TerminalDrawerTrack(props: { collapsed: boolean; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const drawer = ref.current
    if (!drawer) return
    const doc = drawer.ownerDocument
    const returnFocus = props.collapsed && drawer.contains(doc.activeElement)
    // Collapse can animate, but keyboard access must end immediately. Keep the PTYs mounted.
    drawer.inert = props.collapsed
    if (returnFocus) {
      doc.querySelector<HTMLElement>('[data-panel-toggle="terminal"], [data-desktop-header-overflow-btn]')
        ?.focus({ preventScroll: true })
    }
  }, [props.collapsed])
  return <div ref={ref} className={css.terminalDrawerCol} data-dsh-frame-region="terminal">{props.children}</div>
}

const MOTION_SPRING_SMOOTH = 'cubic-bezier(0.22, 1, 0.36, 1)'
const SIDEBAR_OPEN_MS = 220
const SIDEBAR_CLOSE_MS = 140
const RIGHTBAR_OPEN_MS = 220
const RIGHTBAR_CLOSE_MS = 160
const TERMINAL_OPEN_MS = 200
const TERMINAL_CLOSE_MS = 150
const WORKSPACE_NUDGE_MS = 200

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function scheduleTimer(ref: { current: number | null }, delayMs: number, onExpire: () => void): void {
  if (ref.current !== null) window.clearTimeout(ref.current)
  ref.current = window.setTimeout(() => {
    ref.current = null
    onExpire()
  }, delayMs)
}

function clearTimer(ref: { current: number | null }): void {
  if (ref.current === null) return
  window.clearTimeout(ref.current)
  ref.current = null
}

function ownTransitions(element: Element | null): CSSTransition[] {
  if (!element || typeof element.getAnimations !== 'function') return []
  return element.getAnimations().filter(animation => animation instanceof CSSTransition)
}

/** Entering phone layout must not slide a previously closed column across the conversation. */
function settleClosedDrawer(frame: HTMLElement | null, region: 'sidebar' | 'rightbar'): void {
  if (!frame) return
  const column = frame.querySelector(`[data-dsh-frame-region="${region}"]`)
  for (const transition of ownTransitions(column)) {
    if (transition.transitionProperty === 'transform' || transition.transitionProperty === 'visibility') transition.finish()
  }
}

function useShellMotion(params: {
  readonly frameRef: { current: HTMLDivElement | null }
  readonly desktopTabs: boolean
  readonly phone: boolean
  readonly dragging: boolean
  readonly sidebarCollapsed: boolean
  readonly sidebarWidth: number
  readonly rightbarShown: boolean
  readonly rightbarInstant: boolean
  readonly terminalHeight: number
  readonly hideTerminalDrawer: boolean
  readonly workspaceSurfaceRef: { current: HTMLDivElement | null }
}) {
  const {
    frameRef, desktopTabs, phone, dragging, sidebarCollapsed, sidebarWidth,
    rightbarShown, rightbarInstant, terminalHeight, hideTerminalDrawer, workspaceSurfaceRef,
  } = params
  const [sidebarOpening, setSidebarOpening] = useState(false)
  const [closingSidebarWidth, setClosingSidebarWidth] = useState(0)
  const [rightbarAnimating, setRightbarAnimating] = useState(false)
  const [terminalOpening, setTerminalOpening] = useState(false)
  const [closingDrawerHeight, setClosingDrawerHeight] = useState(0)

  const sidebarOpenTimer = useRef<number | null>(null)
  const sidebarCloseTimer = useRef<number | null>(null)
  const rightbarTimer = useRef<number | null>(null)
  const terminalOpenTimer = useRef<number | null>(null)
  const terminalCloseTimer = useRef<number | null>(null)
  const surfaceAnimRef = useRef<Animation | null>(null)

  const prevSidebar = useRef({ collapsed: sidebarCollapsed, width: sidebarWidth, desktopTabs, phone })
  const prevRightbar = useRef({ shown: rightbarShown, phone })
  const prevDrawer = useRef({ height: terminalHeight, desktopTabs, phone })

  const motionEnabled = !minimalModeActive() && !prefersReducedMotion() && !dragging

  useEffect(() => () => {
    clearTimer(sidebarOpenTimer)
    clearTimer(sidebarCloseTimer)
    clearTimer(rightbarTimer)
    clearTimer(terminalOpenTimer)
    clearTimer(terminalCloseTimer)
    surfaceAnimRef.current?.cancel()
  }, [])

  useLayoutEffect(() => {
    const prev = prevSidebar.current
    if (phone && !prev.phone && prev.collapsed && sidebarCollapsed) settleClosedDrawer(frameRef.current, 'sidebar')
    if (!desktopTabs || phone || !motionEnabled) {
      clearTimer(sidebarOpenTimer)
      clearTimer(sidebarCloseTimer)
      if (sidebarOpening) setSidebarOpening(false)
      if (closingSidebarWidth !== 0) setClosingSidebarWidth(0)
    } else if (prev.desktopTabs && !prev.phone) {
      if (prev.collapsed && !sidebarCollapsed) {
        clearTimer(sidebarCloseTimer)
        if (closingSidebarWidth !== 0) setClosingSidebarWidth(0)
        setSidebarOpening(true)
        scheduleTimer(sidebarOpenTimer, SIDEBAR_OPEN_MS, () => { setSidebarOpening(false) })
      } else if (!prev.collapsed && sidebarCollapsed) {
        clearTimer(sidebarOpenTimer)
        if (sidebarOpening) setSidebarOpening(false)
        if (prev.width > 0) {
          setClosingSidebarWidth(prev.width)
          scheduleTimer(sidebarCloseTimer, SIDEBAR_CLOSE_MS, () => { setClosingSidebarWidth(0) })
        }
      }
    }
    prevSidebar.current = { collapsed: sidebarCollapsed, width: sidebarWidth, desktopTabs, phone }
  }, [frameRef, desktopTabs, phone, motionEnabled, sidebarCollapsed, sidebarWidth, sidebarOpening, closingSidebarWidth])

  useLayoutEffect(() => {
    const prev = prevRightbar.current
    if (phone && !prev.phone && !prev.shown && !rightbarShown) settleClosedDrawer(frameRef.current, 'rightbar')
    if (phone || rightbarInstant || !motionEnabled) {
      clearTimer(rightbarTimer)
      if (rightbarAnimating) setRightbarAnimating(false)
    } else if (!prev.phone && prev.shown !== rightbarShown) {
      setRightbarAnimating(true)
      scheduleTimer(
        rightbarTimer,
        rightbarShown ? RIGHTBAR_OPEN_MS : RIGHTBAR_CLOSE_MS,
        () => { setRightbarAnimating(false) },
      )
    }
    prevRightbar.current = { shown: rightbarShown, phone }
  }, [frameRef, phone, rightbarInstant, motionEnabled, rightbarShown, rightbarAnimating])

  useLayoutEffect(() => {
    const prev = prevDrawer.current
    if (!desktopTabs || phone || hideTerminalDrawer || !motionEnabled) {
      clearTimer(terminalOpenTimer)
      clearTimer(terminalCloseTimer)
      if (terminalOpening) setTerminalOpening(false)
      if (closingDrawerHeight !== 0) setClosingDrawerHeight(0)
    } else if (prev.desktopTabs && !prev.phone) {
      if (prev.height === 0 && terminalHeight > 0) {
        clearTimer(terminalCloseTimer)
        if (closingDrawerHeight !== 0) setClosingDrawerHeight(0)
        setTerminalOpening(true)
        scheduleTimer(terminalOpenTimer, TERMINAL_OPEN_MS, () => { setTerminalOpening(false) })
      } else if (prev.height > 0 && terminalHeight === 0) {
        clearTimer(terminalOpenTimer)
        if (terminalOpening) setTerminalOpening(false)
        setClosingDrawerHeight(prev.height)
        scheduleTimer(terminalCloseTimer, TERMINAL_CLOSE_MS, () => { setClosingDrawerHeight(0) })
      }
    }
    prevDrawer.current = { height: terminalHeight, desktopTabs, phone }
  }, [desktopTabs, phone, hideTerminalDrawer, motionEnabled, terminalHeight, terminalOpening, closingDrawerHeight])

  const effectiveSidebarWidth = desktopTabs && !phone && closingSidebarWidth > 0 ? closingSidebarWidth : sidebarWidth
  const animatedTerminalDrawer = desktopTabs && !phone && closingDrawerHeight > 0 ? closingDrawerHeight : terminalHeight
  const prevEffectiveSidebar = useRef({ width: effectiveSidebarWidth, desktopTabs, phone })

  useLayoutEffect(() => {
    const prev = prevEffectiveSidebar.current
    const el = workspaceSurfaceRef.current
    if (
      el !== null
      && typeof el.animate === 'function'
      && desktopTabs && !phone
      && prev.desktopTabs && !prev.phone
      && motionEnabled
      && ((prev.width === 0 && effectiveSidebarWidth > 0) || (prev.width > 0 && effectiveSidebarWidth === 0))
    ) {
      surfaceAnimRef.current?.cancel()
      const deltaX = effectiveSidebarWidth > 0 ? -10 : 8
      surfaceAnimRef.current = el.animate(
        [{ transform: `translateX(${deltaX}px)` }, { transform: 'none' }],
        { duration: WORKSPACE_NUDGE_MS, easing: MOTION_SPRING_SMOOTH },
      )
    }
    prevEffectiveSidebar.current = { width: effectiveSidebarWidth, desktopTabs, phone }
  }, [desktopTabs, phone, motionEnabled, effectiveSidebarWidth, workspaceSurfaceRef])

  return {
    effectiveSidebarWidth,
    animatedTerminalDrawer,
    sidebarOpening: desktopTabs && !phone && sidebarOpening,
    sidebarClosing: desktopTabs && !phone && closingSidebarWidth > 0,
    rightbarAnimating: !phone && !rightbarInstant && rightbarAnimating,
    terminalOpening: desktopTabs && !phone && terminalOpening,
    terminalClosing: desktopTabs && !phone && closingDrawerHeight > 0,
  }
}

/**
 * One drag handle: pointer capture, rAF-throttled dx reports against the drag-start origin.
 * A press that never leaves its origin reports nothing, so it cannot replace a
 * width preference with the rendered drag base.
 * `side` keys the hover-reveal CSS to the owning column.
 */
function DragHandle(props: { side: 'sidebar' | 'rightbar' | 'surfaces'; left?: number; right?: number; onStart: () => void; onDrag: (dx: number) => void; onEnd: () => void }) {
  const [dragging, setDragging] = useState(false)
  const origin = useRef(0)
  const latest = useRef(0)
  const moved = useRef(false)
  const frame = useRef<number | null>(null)
  const capture = useRef<{ element: HTMLDivElement; id: number } | null>(null)
  const callbacks = useRef({ onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd })
  callbacks.current = { onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd }

  const endDrag = useCallback(() => {
    const active = capture.current
    if (active === null) return
    capture.current = null
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
    if (active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
    setDragging(false)
    callbacks.current.onEnd()
  }, [])
  useEffect(() => endDrag, [endDrag])

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || capture.current !== null) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    capture.current = { element: e.currentTarget, id: e.pointerId }
    origin.current = e.clientX
    latest.current = e.clientX
    moved.current = false
    callbacks.current.onStart()
    setDragging(true)
  }, [])
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    latest.current = e.clientX
    if (e.clientX !== origin.current) moved.current = true
    if (!moved.current) return
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      callbacks.current.onDrag(latest.current - origin.current)
    })
  }, [])
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    if (moved.current || e.clientX !== origin.current) callbacks.current.onDrag(e.clientX - origin.current)
    endDrag()
  }, [endDrag])
  const onPointerCancel = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id === e.pointerId) endDrag()
  }, [endDrag])

  // Content-box sizing aligns left/right directly with the column seam; prevent
  // external stylesheets from double-translating handles across center controls.
  return (
    <div
      className={css.handle}
      style={props.right !== undefined ? { right: props.right, transform: 'none' } : { left: props.left, transform: 'none' }}
      data-side={props.side}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
    />
  )
}

/**
 * Physical screen aspect. A keyboard resizes the layout viewport and can
 * flip CSS `orientation` without rotating the device; `availWidth`/`availHeight`
 * stay put. Returns `undefined` when the screen box is missing or square.
 */
function physicalScreenLandscape(): boolean | undefined {
  const width = window.screen.availWidth
  const height = window.screen.availHeight
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) return undefined
  if (width === height) return undefined
  return width > height
}

/**
 * Device rotation, not the viewport's aspect ratio. Prefer
 * `screen.orientation.type`, then the physical screen, then matchMedia.
 * When type and the physical screen disagree, trust the screen: some
 * browsers leave `orientation.type` stale or skip `orientation.change`.
 */
function screenOrientation(): ScreenOrientation | undefined {
  // The DOM lib types screen.orientation as always present, but jsdom and
  // older browsers omit it; the cast mirrors desktop-shell's window.shell probe.
  return (window.screen as Screen & { orientation?: ScreenOrientation }).orientation
}

function readDeviceLandscape(): boolean {
  const type = screenOrientation()?.type
  const fromScreen = physicalScreenLandscape()
  if (typeof type === 'string' && type.length > 0) {
    const fromType = type.startsWith('landscape')
    if (fromScreen !== undefined && fromScreen !== fromType) return fromScreen
    return fromType
  }
  if (fromScreen !== undefined) return fromScreen
  return window.matchMedia('(orientation: landscape)').matches
}

/** EventTarget-shaped target that may be presence-only (e.g. `screen.orientation`). */
interface OptionalEventTarget {
  addEventListener?: (type: string, fn: () => void) => void
  removeEventListener?: (type: string, fn: () => void) => void
}

/** Subscribe only when the target implements EventTarget; a presence-only
 * `screen.orientation` object must not throw and take down the shell. */
function subscribe(
  target: OptionalEventTarget | null | undefined,
  type: string,
  fn: () => void,
): () => void {
  if (target === null || target === undefined) return () => {}
  if (typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') return () => {}
  target.addEventListener(type, fn)
  // The typeof guards above do not narrow the property access inside this closure.
  return () => { target.removeEventListener?.(type, fn) }
}

/** Extra width trailing occupants announced through TITLEBAR_PENDING_ROOM_ATTR. */
function announcedRoom(trailing: HTMLElement): number {
  let room = 0
  for (const element of trailing.querySelectorAll(`[${TITLEBAR_PENDING_ROOM_ATTR}]`)) {
    const value = Number.parseFloat(element.getAttribute(TITLEBAR_PENDING_ROOM_ATTR) ?? '')
    if (Number.isFinite(value)) room += value
  }
  return room
}

/** The four-column frame (see module doc). */
export function AppFrame({
  useStore,
  useSessions,
  usePanelInfo,
  useFoldedLandscape,
  useSidebarOccupied,
  actions,
  renderSlot,
  t,
  bindDesktopTrailingRenderer,
}: AppFrameProps) {
  const layoutInfo = useStore(state => state.layoutInfo)
  const shellMode = useStore(state => state.shellMode)
  // Single source of truth: shellMode.desktopTabs already incorporates `capable && !phone && mode === 'tabs'`
  // and `stores.ts` projects it onto `html[data-desktop-tabs]` via `syncShellModeDataset`.
  const desktopTabs = shellMode.desktopTabs
  // Subscribe narrowly so switching main panels only re-renders AppFrame when a session terminal drawer is actually open.
  const hideTerminalDrawer = usePanelInfo(info => layoutInfo.terminalDrawer > 0 && info.activePanelId !== null)
  // Reserve the caption, session header and a usable composer even when a
  // larger window saved a tall drawer. Never persist this temporary fit.
  const [frameHeight, setFrameHeight] = useState(() => window.innerHeight)
  const drawerLimit = Math.max(TERMINAL_DRAWER_MIN, frameHeight - 288)
  const effectiveTerminalDrawer = hideTerminalDrawer ? 0 : Math.min(layoutInfo.terminalDrawer, drawerLimit)
  const managedSession = useSessions((s) => {
    for (const id of s.ids) {
      const row = s.byId[id]
      if ((row?.retainedBy.mainView ?? 0) > 0) return row?.presentation?.composer === 'managed'
    }
    return false
  })
  // Classic titlebar trailing observer binds to the active non-blank session; desktopTabs
  // owns session header controls inside ConversationSession so tab switches need zero AppFrame renders.
  const activeSession = useSessions((s) => {
    if (desktopTabs) return undefined
    for (const id of s.ids) {
      const row = s.byId[id]
      if ((row?.retainedBy.mainView ?? 0) > 0) return row?.blank === false ? id : undefined
    }
    return undefined
  })
  const frameRef = useRef<HTMLDivElement | null>(null)
  const trailingRef = useRef<HTMLDivElement | null>(null)
  const workspaceSurfaceRef = useRef<HTMLDivElement | null>(null)
  const viewport = layoutInfo.viewportWidth
  const [landscape, setLandscape] = useState(() => readDeviceLandscape())
  const phone = viewport < PHONE_MAX && !landscape
  useLayoutEffect(() => {
    actions.setShellPhone(phone)
  }, [actions, phone])
  const [frameLeftInset, setFrameLeftInset] = useState(0)
  const [trailingWidth, setTrailingWidth] = useState(0)
  const publishedTrailingWidth = useRef(0)
  // Transitions running inside the cluster (element → property names). While
  // any are in flight the reserve publishes at transition edges only, so a
  // 200ms label reveal does not reflow the conversation header every frame.
  const trailingTransitions = useRef(new Map<Element, Set<string>>())
  const measureTrailing = useCallback((room = 0, hold = false) => {
    const trailing = trailingRef.current
    /* v8 ignore next -- the trailing cluster mounts unconditionally with the frame. */
    if (trailing === null) return
    const inset = Number.parseFloat(window.getComputedStyle(trailing).marginRight) || 0
    // Round up so fractional widths cannot lose the conversation's clearance.
    let width = Math.max(0, Math.ceil(trailing.getBoundingClientRect().width + inset + room))
    // Mid-transition publishes never shrink the reserve: a collapsing capsule
    // still occupies the expanded space until its transition settles.
    if (hold) width = Math.max(width, publishedTrailingWidth.current)
    if (width === publishedTrailingWidth.current) return
    publishedTrailingWidth.current = width
    setTrailingWidth(width)
  }, [])
  // True when no transition runs inside the cluster. Detached elements keep
  // no transition and may never fire transitioncancel, so entries that left
  // the cluster are dropped here instead of wedging the reserve.
  const trailingIdle = useCallback(() => {
    const trailing = trailingRef.current
    const active = trailingTransitions.current
    if (trailing !== null) {
      for (const element of active.keys()) if (!trailing.contains(element)) active.delete(element)
    }
    return active.size === 0
  }, [])

  // This seat changes independently of the frame: a Session's Git controls
  // arrive after navigation. Bind its observer to that Session's lifetime and
  // publish before paint, rather than queueing it with viewport measurements.
  useLayoutEffect(() => {
    const trailing = trailingRef.current
    /* v8 ignore next -- the trailing cluster mounts unconditionally with the frame. */
    if (trailing === null) return
    let disposed = false
    const active = trailingTransitions.current
    active.clear()
    const observer = new ResizeObserver(() => {
      if (disposed) return
      if (!trailingIdle()) return
      measureTrailing()
    })
    observer.observe(trailing)
    const styleObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(() => {
        if (disposed || !trailingIdle()) return
        measureTrailing()
      })
      : null
    styleObserver?.observe(trailing, { attributes: true, attributeFilter: ['style'] })
    const onRun = (event: Event): void => {
      if (!(event instanceof TransitionEvent) || !(event.target instanceof Element)) return
      trailingIdle()
      const properties = active.get(event.target) ?? new Set<string>()
      properties.add(event.propertyName)
      active.set(event.target, properties)
      // A reveal start concedes the announced final width in one publish.
      measureTrailing(announcedRoom(trailing), true)
    }
    const onSettle = (event: Event): void => {
      if (!(event instanceof TransitionEvent) || !(event.target instanceof Element)) return
      const properties = active.get(event.target)
      if (properties === undefined) return
      properties.delete(event.propertyName)
      if (properties.size === 0) active.delete(event.target)
      if (active.size === 0 && !disposed) measureTrailing()
    }
    trailing.addEventListener('transitionrun', onRun)
    trailing.addEventListener('transitionend', onSettle)
    trailing.addEventListener('transitioncancel', onSettle)
    return () => {
      disposed = true
      observer.disconnect()
      styleObserver?.disconnect()
      active.clear()
      trailing.removeEventListener('transitionrun', onRun)
      trailing.removeEventListener('transitionend', onSettle)
      trailing.removeEventListener('transitioncancel', onSettle)
    }
  }, [activeSession, desktopTabs, measureTrailing, trailingIdle])

  // Session switch on phone/tablet: drop the overlay/re-expanded drawer
  // without rewriting the wide-window width preference.
  const lastSession = useRef(activeSession)
  useLayoutEffect(() => {
    if (activeSession === undefined) return
    if (lastSession.current !== undefined && lastSession.current !== activeSession) {
      actions.closeNarrowSidebar()
    }
    lastSession.current = activeSession
  }, [actions, activeSession])

  // Track the frame box and device rotation together. Cap width to innerWidth
  // so a min-content overflow cannot promote the shell out of the phone/narrow
  // bands. Re-read landscape on resize as well as orientation.change: some
  // mobile browsers skip that event after a rotate.
  useEffect(() => {
    const frameElement = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (frameElement === null) return
    const el = frameElement
    let disposed = false
    let raf: number | null = null
    let rafFallback: number | null = null
    let zeroWidthRetry: number | null = null
    const scheduleZeroWidthRetry = (): void => {
      if (zeroWidthRetry !== null) return
      zeroWidthRetry = window.setTimeout(() => {
        zeroWidthRetry = null
        apply()
      }, 50)
    }
    function measure(): void {
      if (disposed) return
      if (rafFallback !== null) {
        window.clearTimeout(rafFallback)
        rafFallback = null
      }
      raf = null
      setLandscape(readDeviceLandscape())
      const { width: frameWidth, height } = el.getBoundingClientRect()
      if (height > 0) setFrameHeight(Math.floor(height))
      // The layout solver fits the frame's content box: a skin may inset the
      // grid from a wallpaper, and fixed columns must not overflow that inset.
      const computed = window.getComputedStyle(el)
      const leftInset = Number.parseFloat(computed.paddingLeft) || 0
      const rightInset = Number.parseFloat(computed.paddingRight) || 0
      const horizontalPadding = leftInset + rightInset
      const contentWidth = Math.max(0, frameWidth - horizontalPadding)
      const windowWidth = window.innerWidth
      const width = contentWidth > 0
        ? Math.min(contentWidth, windowWidth > 0 ? windowWidth : contentWidth)
        : windowWidth
      setFrameLeftInset(prev => (prev === leftInset ? prev : leftInset))
      if (width > 0) actions.setViewportWidth(width)
      else scheduleZeroWidthRetry()
    }
    function apply(): void {
      if (disposed || raf !== null) return
      raf = requestAnimationFrame(measure)
      rafFallback = window.setTimeout(() => {
        if (raf === null) return
        cancelAnimationFrame(raf)
        measure()
      }, 100)
    }
    // First frame: measure synchronously so the store's window-width bootstrap
    // is replaced by the real frame box before paint; observer reports coalesce
    // through the rAF path below.
    measure()
    const observer = new ResizeObserver(apply)
    observer.observe(el)
    window.addEventListener('resize', apply)
    const stopMedia = subscribe(window.matchMedia('(orientation: landscape)'), 'change', apply)
    const stopOrientation = subscribe(window.screen.orientation, 'change', apply)
    const stopVisual = subscribe(window.visualViewport, 'resize', apply)
    return () => {
      disposed = true
      observer.disconnect()
      window.removeEventListener('resize', apply)
      stopMedia()
      stopOrientation()
      stopVisual()
      if (raf !== null) cancelAnimationFrame(raf)
      if (rafFallback !== null) window.clearTimeout(rafFallback)
      if (zeroWidthRetry !== null) window.clearTimeout(zeroWidthRetry)
    }
  }, [actions])

  // Narrow viewports auto-collapse the sidebar; the store mirror keeps
  // toggleSidebar's semantics right (narrow toggles flip the manual
  // re-expand override, stores.ts). Collapsed is decided here, so the
  // solver stays breakpoint-free: a narrow re-expand passes the preference
  // (or the default when the wide preference is closed) and the center
  // absorbs the squeeze.
  // Phone landscape keeps the sidebar in the grid; desktop window width
  // still determines collapse regardless of the monitor's orientation.
  const desktop = document.documentElement.hasAttribute('data-windows-titlebar')
    || ['win32', 'darwin', 'linux'].includes(document.documentElement.dataset.platform ?? '')
  const narrow = viewport < SIDEBAR_AUTO_COLLAPSE && (desktop || !landscape)
  // Desktop Git actions keep their seat even when the window is narrow.
  // Browser phone drawers retain their separate navigation chrome.
  const compactHeader = viewport < SIDEBAR_AUTO_COLLAPSE
  const clusterVisible = desktop || viewport >= PHONE_MAX
  // Keep the focused Session control reachable when browser tools fold away.
  const sessionOnly = !clusterVisible && activeSession !== undefined && !managedSession
  // Width reports also update the store's fallback reading, even when the
  // device orientation keeps this frame's narrow reading unchanged.
  useEffect(() => { actions.setNarrow(narrow) }, [actions, narrow, viewport])
  const foldedLandscape = useFoldedLandscape(folded => folded)
  const centeredSidebar = foldedLandscape && !desktop && viewport >= PHONE_MAX
  const sidebarOccupied = useSidebarOccupied(occupied => occupied)
  const sidebarCollapsed = !sidebarOccupied || (narrow ? !layoutInfo.narrowExpanded : layoutInfo.sidebar === 0)
  const [dragging, setDragging] = useState(false)
  const [settledPosture, setSettledPosture] = useState(centeredSidebar)
  const folding = centeredSidebar !== settledPosture && !sidebarCollapsed && !phone && !dragging && !prefersReducedMotion()
  useLayoutEffect(() => {
    if (settledPosture === centeredSidebar) return
    // Let the grid and the sidebar follow one transition. A collapsed rail,
    // reduced motion or an unchanged width has no transition to wait for.
    const track = folding && ownTransitions(frameRef.current).find(transition => transition.transitionProperty === 'grid-template-columns')
    const settle = () => { setSettledPosture(centeredSidebar) }
    if (!track) {
      settle()
      return
    }
    track.addEventListener('finish', settle)
    track.addEventListener('cancel', settle)
    return () => {
      track.removeEventListener('finish', settle)
      track.removeEventListener('cancel', settle)
    }
  }, [centeredSidebar, folding, settledPosture])
  const sidebarPreference = sidebarCollapsed
    ? 0
    : layoutInfo.sidebar === 0 ? SIDEBAR_DEFAULT : layoutInfo.sidebar
  const rightbarPreference = layoutInfo.rightbar ?? viewport * RIGHTBAR_DEFAULT_RATIO
  // Desktop reopen controls occupy the top tabbar, macOS session header, or Windows caption row.
  const collapsedWidth = !sidebarOccupied || desktopTabs
    || document.documentElement.dataset.platform === 'darwin'
    || document.documentElement.hasAttribute('data-windows-titlebar') ? 0 : SIDEBAR_COLLAPSED
  // Opening on a narrow frame collapses the left sidebar. Eligibility must
  // include that space before the occupant's first shown report arrives.
  const normal = computeColumns(
    viewport,
    !layoutInfo.rightbarShown && narrow ? 0 : sidebarPreference,
    rightbarPreference,
    0,
    collapsedWidth,
    centeredSidebar,
  )
  const cols = computeColumns(
    viewport,
    sidebarPreference,
    layoutInfo.rightbarTrack ? rightbarPreference : 0,
    0,
    collapsedWidth,
    centeredSidebar,
  )
  const colsRef = useRef(cols)
  colsRef.current = cols
  const rightbarWidth = useRef(normal.rightbar)
  rightbarWidth.current = normal.rightbar
  const drawerWidth = Math.min(PHONE_DRAWER, Math.max(SIDEBAR_MIN, viewport - 48))
  const sidebarWidth = phone ? (sidebarCollapsed ? 0 : drawerWidth) : cols.sidebar
  const sidebarHidden = sidebarWidth === 0
  const phoneDrawerOpen = phone && !sidebarCollapsed
  const rightbarTracked = layoutInfo.rightbarTrack && cols.rightbar > 0
  const clusterOverConversation = clusterVisible || sessionOnly
  const titlebarDensity = resolveTitlebarDensity(
    rightbarTracked ? Math.min(cols.center, cols.rightbar) : cols.center,
    clusterOverConversation,
  )
  const conversationReserve = titlebarConversationReserve(clusterOverConversation, trailingWidth, cols.rightbar)

  // The drag base is the rendered width captured at drag start (grabbing a
  // concession-clamped panel must not jump back to the stored preference);
  // it stays frozen for the whole gesture so dx deltas do not compound.
  const sidebarBase = useRef(0)
  const rightbarBase = useRef(0)
  const onDragEnd = useCallback(() => { setDragging(false) }, [])
  const onSidebarStart = useCallback(() => { sidebarBase.current = colsRef.current.sidebar; setDragging(true) }, [])
  const onRightbarStart = useCallback(() => { rightbarBase.current = rightbarWidth.current; setDragging(true) }, [])
  const onSidebarDrag = useCallback((dx: number) => {
    actions.setSidebar(sidebarBase.current + dx)
  }, [actions])
  const onRightbarDrag = useCallback((dx: number) => {
    actions.setRightbar(rightbarBase.current - dx)
  }, [actions])
  const darwinDesktop = document.documentElement.dataset.platform === 'darwin'
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const productTitle = process.env.DSH_CLIENT_TITLE ?? t('brand.localBuild')
  const topbarBrandTitle = (process.env.DSH_CLIENT_TITLE ?? '').trim() || 'Wisle'
  const sidebar = useMemo(() => renderSlot('sidebar', {
    collapsed: sidebarCollapsed,
    width: sidebarWidth,
    ...(phone ? { drawer: true } : {}),
    ...(folding ? { animating: true } : {}),
  }), [renderSlot, sidebarCollapsed, sidebarWidth, phone, folding])
  const main = useMemo(() => (
    <MainPanel usePanelInfo={usePanelInfo} renderSlot={renderSlot} />
  ), [usePanelInfo, renderSlot])
  const needsLeadingSlot = desktopTabs || (document.documentElement.dataset.platform === 'darwin' && sidebarCollapsed)
  const leadingSlot = useMemo(() => (
    needsLeadingSlot ? renderSlot('shell.leading', {}) : null
  ), [needsLeadingSlot, renderSlot])
  const tabsSlot = useMemo(() => (
    desktopTabs ? renderSlot('shell.titlebar.tabs', {}) : null
  ), [desktopTabs, renderSlot])
  const drawerCollapsed = effectiveTerminalDrawer === 0
  const terminalDrawerSlot = useMemo(() => renderSlot('shell.terminalDrawer', { collapsed: drawerCollapsed, drawerLimit }),
    [renderSlot, drawerCollapsed, drawerLimit])
  const rightbarSlot = useMemo(() => renderSlot('rightbar', {
    width: normal.rightbar,
    viewportWidth: viewport,
    canShow: normal.rightbar > 0,
  }), [renderSlot, normal.rightbar, viewport])
  const bottomSlot = useMemo(() => renderSlot('shell.bottom', {}), [renderSlot])
  const overlays = useMemo(() => renderSlot('shell.overlay', {}), [renderSlot])

  const trailingOwnerProps = useMemo(() => ({
    surfaces: 0,
    rightbarShown: layoutInfo.rightbarShown,
    terminalDrawer: layoutInfo.terminalDrawer,
    managedSession,
    density: titlebarDensity,
  }), [layoutInfo.rightbarShown, layoutInfo.terminalDrawer, managedSession, titlebarDensity])

  // Measure classic titlebar trailing reserve only when classic trailing inputs change.
  // Reading inline `style.marginRight` is O(1) and triggers zero layout reflow.
  const trailingMarginRight = desktopTabs ? '' : (trailingRef.current?.style.marginRight ?? '')
  useLayoutEffect(() => {
    if (desktopTabs) return
    if (trailingIdle()) measureTrailing()
  }, [desktopTabs, activeSession, clusterVisible, managedSession, titlebarDensity, trailingMarginRight, trailingIdle, measureTrailing])

  // The tabs header owns the controls. Classic keeps its panel buttons in the frame
  // and renders workspace controls next to the session's other utilities.
  const desktopTrailingRef = useRef<((only?: string) => ReactNode) | null>(null)
  const workspaceInHeader = desktopTabs || desktop
  desktopTrailingRef.current = workspaceInHeader
    ? (only?: string) => renderSlot(
      'shell.titlebar.trailing',
      { ...trailingOwnerProps, hideLayoutToggles: only !== 'panel-toggles' },
      only === undefined ? undefined : { only },
    )
    : null
  bindDesktopTrailingRenderer?.(workspaceInHeader ? (only?: string) => desktopTrailingRef.current?.(only) ?? null : null)
  useEffect(() => () => {
    bindDesktopTrailingRenderer?.(null)
  }, [bindDesktopTrailingRenderer])

  const trailingNode = desktopTabs ? null : (
    <div
      ref={trailingRef}
      className={css.titlebarTrailing}
      data-titlebar-trailing
      data-window-drag-controls
      data-titlebar-trailing-over-surfaces={!rightbarTracked || undefined}
      id="dshd-shell-titlebar-trailing"
    >
      {renderSlot('shell.titlebar.trailing',
        workspaceInHeader ? { ...trailingOwnerProps, workspaceInHeader } : trailingOwnerProps,
        sessionOnly ? { only: 'session-panel' } : undefined,
      )}
    </div>
  )

  const motion = useShellMotion({
    frameRef,
    desktopTabs,
    phone,
    dragging,
    sidebarCollapsed,
    sidebarWidth: cols.sidebar,
    rightbarShown: layoutInfo.rightbarShown,
    rightbarInstant: layoutInfo.rightbarInstant,
    terminalHeight: effectiveTerminalDrawer,
    hideTerminalDrawer,
    workspaceSurfaceRef,
  })

  return (
    <div
      ref={frameRef}
      className={css.frame}
      style={{
        ...(document.documentElement.hasAttribute('data-windows-titlebar')
          ? { '--dsh-windows-sidebar-width': `${cols.sidebar}px` } : {}),
        ...(desktopTabs
          ? {
            gridTemplateColumns: `${motion.effectiveSidebarWidth}px minmax(0, 1fr)`,
            gridTemplateRows: 'var(--dsh-desktop-topbar-height, 40px) minmax(0, 1fr) auto',
          }
          : {
            gridTemplateColumns: phone
              ? `0px minmax(0, 1fr) ${cols.rightbar}px 0px`
              : `${cols.sidebar}px minmax(0, 1fr) ${cols.rightbar}px 0px`,
            gridTemplateRows: `auto minmax(0, 1fr) ${effectiveTerminalDrawer}px auto`,
          }),
        '--dshd-titlebar-conversation-reserve': `${conversationReserve}px`,
      } as CSSProperties}
      data-desktop-tabs={desktopTabs || undefined}
      data-animating={folding || undefined}
      data-sidebar-collapsed={sidebarCollapsed || undefined}
      data-sidebar-opening={motion.sidebarOpening || undefined}
      data-sidebar-closing={motion.sidebarClosing || undefined}
      data-dsh-frame
      data-details-collapsed={rightbarTracked ? undefined : true}
      data-rightbar-collapsed={cols.rightbar === 0 || undefined}
      data-rightbar-fullscreen={layoutInfo.rightbarFullscreen || undefined}
      data-rightbar-instant={layoutInfo.rightbarInstant || undefined}
      data-rightbar-animating={motion.rightbarAnimating || undefined}
      data-surfaces-collapsed={cols.surfaces === 0 || undefined}
      data-terminal-drawer-collapsed={motion.animatedTerminalDrawer === 0 || undefined}
      data-terminal-opening={motion.terminalOpening || undefined}
      data-terminal-closing={motion.terminalClosing || undefined}
      data-phone={phone || undefined}
      data-phone-sidebar={phoneDrawerOpen || undefined}
      data-phone-details={phone && layoutInfo.rightbarShown || undefined}
      data-compact-header={compactHeader || undefined}
      data-titlebar-trailing-hidden={!clusterVisible || undefined}
      data-titlebar-session-only={sessionOnly || undefined}
      data-titlebar-density={titlebarDensity}
      data-titlebar-over-conversation={clusterOverConversation || undefined}
      data-dragging={dragging || undefined}
    >
      <DocumentTitle
        productTitle={productTitle}
        useSessions={useSessions}
        usePanelInfo={usePanelInfo}
      />
      <div className={css.captionDrag} data-dshd-caption="band" aria-hidden="true" />
      {desktopTabs ? (
        <header className={css.desktopTopbar} data-desktop-topbar="">
          <div
            className={css.topbarLeading}
            style={sidebarCollapsed ? undefined : { width: `${cols.sidebar}px` }}
            data-shell-leading-band
            data-window-drag-controls
          >
            {!sidebarCollapsed && !darwinDesktop && !windowsTitlebar && (
              <span className={css.topbarBrand} data-dsh-topbar-brand="true">
                {topbarBrandTitle}
              </span>
            )}
            {leadingSlot}
            {sidebarCollapsed && <span className={css.topbarCollapsedSep} aria-hidden="true" />}
          </div>
          <div className={css.topbarTabs} data-desktop-tabs-strip="" data-window-drag-controls>
            {tabsSlot}
          </div>
          <div className={css.topbarDragSpacer} data-desktop-topbar-drag-spacer="" aria-hidden="true" />
          <div className={css.topbarWindowInset} aria-hidden="true" />
        </header>
      ) : (
        darwinDesktop && !phone && sidebarCollapsed && (
          <div className={css.leadingSeat} data-shell-leading-band>
            {leadingSlot}
          </div>
        )
      )}
      {phone && sidebarOccupied && sidebarCollapsed && (
        <button
          type="button"
          data-sidebar-opener
          aria-haspopup="dialog"
          className={css.phoneMenu}
          aria-label={t('sidebar.open')}
          onClick={() => { actions.toggleSidebar() }}
        >
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <path d="M2.5 4h11M2.5 8h11M2.5 12h11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      )}
      {phone && sidebarOccupied && (
        <button
          type="button"
          data-sidebar-mask
          className={css.phoneBackdrop}
          disabled={!phoneDrawerOpen}
          aria-hidden={!phoneDrawerOpen || undefined}
          aria-label={t('sidebar.close')}
          onClick={() => { actions.toggleSidebar() }}
        />
      )}
      {/* Commit inert with the DOM so the drawer can focus its first control
          during its own layout effect. A hidden column keeps its actions mounted. */}
      <div className={css.sidebarCol} data-dsh-frame-region="sidebar"
        inert={sidebarHidden} aria-hidden={sidebarHidden || undefined}>
        {/* Render-site slot call with live concession output: a closed
            sidebar keeps the mounted slot at the compact-rail width, and the
            component sees its rendered state as owner params decided here
            (collapsed follows the resolved rail, so a derived auto-collapse
            renders the rail UI too). Phone mode reports width 0 when the
            drawer is closed — there is no rail. */}
        <div className={css.sidebarMotionInner}>
          {sidebar}
        </div>
      </div>
      {/* Stable DOM topology across desktopTabs <-> classic switches:
          classic mode flattens .workspaceShell/.workspaceSurface via `display: contents`
          so Conversation, TerminalDrawer, and Rightbar never unmount/remount on toggle. */}
      <div className={css.workspaceShell} data-workspace-shell="" inert={phoneDrawerOpen}>
        <div
          ref={workspaceSurfaceRef}
          className={css.workspaceSurface}
          data-workspace-surface=""
          style={desktopTabs ? {
            gridTemplateColumns: `minmax(0, 1fr) ${cols.rightbar}px 0px`,
            gridTemplateRows: `44px minmax(0, 1fr) ${motion.animatedTerminalDrawer}px`,
          } : undefined}
        >
          <CenterColumn>{main}</CenterColumn>
          <TerminalDrawerTrack collapsed={effectiveTerminalDrawer === 0}>
            <div className={css.terminalMotionInner}>{terminalDrawerSlot}</div>
          </TerminalDrawerTrack>
          <RightbarColumn>
            {rightbarSlot}
          </RightbarColumn>
          {desktopTabs && layoutInfo.rightbarShown && !layoutInfo.rightbarFullscreen && normal.rightbar > 0 && (
            <DragHandle side="rightbar" right={normal.rightbar} onStart={onRightbarStart} onDrag={onRightbarDrag} onEnd={onDragEnd} />
          )}
        </div>
      </div>
      <div className={css.bottomRow} data-shell-bottom data-dsh-frame-region="bottom">
        {bottomSlot}
      </div>
      <div className={css.overlayLayer} data-shell-overlay>
        {overlays}
      </div>
      {!desktopTabs && (
        <>
          <div className={css.titlebarBand} data-titlebar-row />
          {trailingNode}
        </>
      )}
      {/* The collapsed rail is fixed-width: no resize handle while closed.
          Phone drawers are overlays — dragging a column edge does not apply.
          The rightbar handle sits on the track's left edge, which stops short
          of the surfaces column when that one is open. */}
      {!phone && !centeredSidebar && !sidebarCollapsed && <DragHandle side="sidebar" left={frameLeftInset + cols.sidebar} onStart={onSidebarStart} onDrag={onSidebarDrag} onEnd={onDragEnd} />}
      {!desktopTabs && !phone && layoutInfo.rightbarShown && !layoutInfo.rightbarFullscreen && normal.rightbar > 0 && (
        <DragHandle side="rightbar" left={frameLeftInset + viewport - normal.rightbar - cols.surfaces} onStart={onRightbarStart} onDrag={onRightbarDrag} onEnd={onDragEnd} />
      )}
    </div>
  )
}
