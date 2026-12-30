/**
 * Multi-session top tab bar hosted in the desktop 40px global titlebar
 * (`shell.titlebar.tabs`). Renders borderless 30px tabs with a custom
 * `shell.titlebar.tabs.leading` icon slot (e.g. Bot rounded avatars), a
 * lightweight stroke icon fallback for ordinary sessions, and hover-reveal
 * close controls beside the status dot, isolating per-tab state inside
 * `React.memo(SessionTabItem)` with an O(1) workspace lookup Map.
 */
import {
  memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type DragEvent as ReactDragEvent, type FocusEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent,
} from 'react'
import clsx from 'clsx'
import {
  IconAgentPresetOutlineMedium, IconChevronDownOutlineMedium, IconCloseOutlineMedium, IconPlusOutlineMedium, Menu, minimalModeActive, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  HostObservable, PropsLocale, PropsRenderSlots, PropsRuntime, SnapshotSelectorHook,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import { replaceTabId, SESSION_TABS_KEY } from './session-tabs.ts'
import { isRemoteWorkspace, type WorkspaceRemoteMetadata } from './tree.ts'
import css from './SessionTabBar.module.css'

const SESSIONS_PURGED_EVENT = 'dsh:sessions-purged'
const SESSION_REPLACED_EVENT = 'dsh:session-replaced'
const SESSION_DRAG_TYPE = 'application/x-dsh-session'
const MAX_TABS = 16
const TAB_GAP_PX = 4
const DRAG_THRESHOLD_PX = 5
const AUTO_SCROLL_EDGE_PX = 28
const AUTO_SCROLL_MAX_STEP_PX = 10

export interface SessionTabBarInjected {
  hooks: {
    mainSessionId: HostObservable<SessionId | undefined>
  }
  openSession: (sessionId: SessionId) => void
  startSession: () => void
  focusConversation: () => void
}

export type SessionTabBarProps =
  & PropsRuntime<'shell.titlebar.tabs'>
  & Partial<PropsRenderSlots<'shell.titlebar.tabs.leading'>>
  & Omit<SessionTabBarInjected, 'hooks'>
  & { readonly useMainSessionId?: SnapshotSelectorHook<SessionId | undefined> | undefined }
  & PropsLocale<'workspace'>

const NOOP_MAIN_SESSION_HOOK: SnapshotSelectorHook<SessionId | undefined> = selector => selector(undefined)

function readStoredTabs(): SessionId[] {
  try {
    const raw = window.localStorage.getItem(SESSION_TABS_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((value): value is SessionId => typeof value === 'string' && value.length > 0).slice(0, MAX_TABS)
  } catch {
    return []
  }
}

function persistTabs(tabs: readonly SessionId[]): void {
  try {
    window.localStorage.setItem(SESSION_TABS_KEY, JSON.stringify(tabs.slice(0, MAX_TABS)))
  } catch {
    // Ignore storage quota or sandbox denials.
  }
}

function cwdLeaf(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined
  const trimmed = cwd.replace(/[\\/]+$/, '')
  if (!trimmed) return undefined
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

function resolveTabWorkspaceName(
  session: SessionSummary,
  workspaceNameFromMap: string | undefined,
  fallbackLabel: string,
): string {
  const wsName = workspaceNameFromMap
    ?? (session.presentation?.title.trim() || cwdLeaf(session.cwd) || fallbackLabel)
  return wsName.trim() || fallbackLabel
}

function hasSessionAgentPreset(session: SessionSummary): boolean {
  if (session.presentation?.owner) return false
  const value = session.projectionValues?.agentPreset
  return typeof value === 'string' && value.length > 0
}

function SessionTabChatIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.4 2.75h9.2A1.65 1.65 0 0 1 14.25 4.4v5.7a1.65 1.65 0 0 1-1.65 1.65H6.6l-2.85 2.1v-2.1H3.4a1.65 1.65 0 0 1-1.65-1.65V4.4A1.65 1.65 0 0 1 3.4 2.75Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function SessionTabLeadingVisual({
  id,
  hasAgentPreset,
  renderSlot,
}: {
  readonly id: SessionId
  readonly hasAgentPreset: boolean
  readonly renderSlot: SessionTabBarProps['renderSlot']
}) {
  return (
    <span className={css.leadingIcon} data-dsh-session-tab-leading="">
      {renderSlot?.('shell.titlebar.tabs.leading', { sessionId: id })}
      <span className={css.fallbackIcon} data-dsh-session-tab-fallback-icon="" aria-hidden="true">
        {hasAgentPreset ? <IconAgentPresetOutlineMedium size={16} /> : <SessionTabChatIcon />}
      </span>
    </span>
  )
}

function sameSessionIds(left: readonly SessionId[], right: readonly SessionId[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function hasSessionDrag(types: readonly string[] | DOMStringList): boolean {
  for (let i = 0; i < types.length; i += 1) {
    if (types[i] === SESSION_DRAG_TYPE) return true
  }
  return false
}

function reorderTabIds(
  tabIds: readonly SessionId[],
  visibleIds: readonly SessionId[],
  draggedId: SessionId,
  targetVisibleIndex: number,
): SessionId[] | null {
  const fromVisibleIndex = visibleIds.indexOf(draggedId)
  if (fromVisibleIndex === -1 || visibleIds.length < 2) return null
  const clamped = Math.max(0, Math.min(targetVisibleIndex, visibleIds.length - 1))
  if (clamped === fromVisibleIndex) return null
  const without = visibleIds.filter(id => id !== draggedId)
  const nextVisible = [
    ...without.slice(0, clamped),
    draggedId,
    ...without.slice(clamped),
  ]
  const visibleSet = new Set(visibleIds)
  let cursor = 0
  const next = tabIds.map((id) => {
    if (!visibleSet.has(id)) return id
    const replacement = nextVisible[cursor]
    cursor += 1
    return replacement ?? id
  })
  return sameSessionIds(tabIds, next) ? null : next
}

function resolvePointerDropTarget(
  visibleIds: readonly SessionId[],
  draggedId: SessionId,
  tabNodes: ReadonlyMap<SessionId, HTMLDivElement>,
  strip: HTMLDivElement | null,
  clientX: number,
): { readonly targetVisibleIndex: number; readonly dropSlotIndex: number | null } {
  const fromIndex = visibleIds.indexOf(draggedId)
  if (fromIndex === -1 || visibleIds.length < 2) {
    return { targetVisibleIndex: Math.max(0, fromIndex), dropSlotIndex: null }
  }
  const stripRect = strip?.getBoundingClientRect()
  const stripOriginX = strip !== null && stripRect !== undefined && stripRect.width > 0
    ? stripRect.left + strip.clientLeft - strip.scrollLeft
    : null
  let targetVisibleIndex = 0
  for (const id of visibleIds) {
    if (id === draggedId) continue
    const node = tabNodes.get(id)
    if (node === undefined) continue
    let midpoint: number
    if (stripOriginX !== null && node.offsetWidth > 0) {
      midpoint = stripOriginX + node.offsetLeft + node.offsetWidth / 2
    } else {
      const rect = node.getBoundingClientRect()
      if (rect.width <= 0) continue
      midpoint = rect.left + rect.width / 2
    }
    if (clientX >= midpoint) {
      targetVisibleIndex += 1
    }
  }
  if (targetVisibleIndex === fromIndex) {
    return { targetVisibleIndex, dropSlotIndex: null }
  }
  const dropSlotIndex = targetVisibleIndex < fromIndex
    ? targetVisibleIndex
    : targetVisibleIndex + 1
  return { targetVisibleIndex, dropSlotIndex }
}

function computeAutoScrollDelta(strip: HTMLDivElement, clientX: number): number {
  if (strip.scrollWidth <= strip.clientWidth + 1) return 0
  const rect = strip.getBoundingClientRect()
  if (rect.width <= 0) return 0
  if (clientX < rect.left + AUTO_SCROLL_EDGE_PX && strip.scrollLeft > 0) {
    const ratio = Math.min(1, Math.max(0.2, (rect.left + AUTO_SCROLL_EDGE_PX - clientX) / AUTO_SCROLL_EDGE_PX))
    return -Math.ceil(AUTO_SCROLL_MAX_STEP_PX * ratio)
  }
  const maxScroll = strip.scrollWidth - strip.clientWidth
  if (clientX > rect.right - AUTO_SCROLL_EDGE_PX && strip.scrollLeft < maxScroll) {
    const ratio = Math.min(1, Math.max(0.2, (clientX - (rect.right - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX))
    return Math.ceil(AUTO_SCROLL_MAX_STEP_PX * ratio)
  }
  return 0
}

function resolveSidebarDropSlot(element: HTMLDivElement, index: number, clientX: number): number {
  const rect = element.getBoundingClientRect()
  if (rect.width > 0 && clientX >= rect.left + rect.width / 2) {
    return index + 1
  }
  return index
}

function resolveBarDropSlot(
  visibleIds: readonly SessionId[],
  tabNodes: ReadonlyMap<SessionId, HTMLDivElement>,
  strip: HTMLDivElement | null,
  clientX: number,
): number {
  if (visibleIds.length === 0) return 0
  const stripRect = strip?.getBoundingClientRect()
  if (stripRect !== undefined && stripRect.width > 0 && clientX >= stripRect.right) {
    return visibleIds.length
  }
  for (let i = 0; i < visibleIds.length; i += 1) {
    const node = tabNodes.get(visibleIds[i]!)
    if (node === undefined) continue
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0) continue
    if (clientX < rect.left + rect.width / 2) return i
  }
  return visibleIds.length
}

interface PointerTabDrag {
  readonly id: SessionId
  readonly pointerId: number
  readonly element: HTMLDivElement
  readonly startX: number
  readonly startY: number
  readonly startScrollLeft: number
  readonly startOffsetLeft: number
  readonly startWidth: number
  readonly slotStep: number
  started: boolean
  lastClientX: number
  currentDx: number
  targetVisibleIndex: number | null
  readonly displacedSiblings: Map<SessionId, number>
  readonly cleanup: () => void
}

interface SessionTabItemProps {
  readonly id: SessionId
  readonly index: number
  readonly active: boolean
  readonly focusable: boolean
  readonly dragging: boolean
  readonly dropBefore: boolean
  readonly dropAfter: boolean
  readonly showDropBeam: boolean
  readonly workspaceName: string | undefined
  readonly renderSlot: SessionTabBarProps['renderSlot']
  readonly useSessions: SessionTabBarProps['useSessions']
  readonly useSessionStatus: SessionTabBarProps['useSessionStatus']
  readonly bindNode: (id: SessionId, node: HTMLDivElement | null) => void
  readonly onSelect: (id: SessionId) => void
  readonly onClose: (id: SessionId) => void
  readonly onPointerDownTab: (id: SessionId, event: ReactPointerEvent<HTMLDivElement>) => void
  readonly onDragOverTab: (slotIndex: number) => void
  readonly onDropTab: (rawId: string, slotIndex: number) => void
  readonly t: SessionTabBarProps['t']
}

interface ExitingTabGhost {
  readonly key: string
  readonly id: SessionId
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly title: string
  readonly hasAgentPreset: boolean
  readonly active: boolean
}

const TAB_EXIT_MS = 120

function motionDisabled(): boolean {
  return minimalModeActive() || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}

/** Atomic tab cell: subscribes only to its own session summary and status entry. */
const SessionTabItem = memo(function SessionTabItem({
  id,
  index,
  active,
  focusable,
  dragging,
  dropBefore,
  dropAfter,
  showDropBeam,
  workspaceName,
  renderSlot,
  useSessions,
  useSessionStatus,
  bindNode,
  onSelect,
  onClose,
  onPointerDownTab,
  onDragOverTab,
  onDropTab,
  t,
}: SessionTabItemProps) {
  const summary = useSessions(s => s.byId[id])
  const status = useSessionStatus(s => s.get(id))
  if (summary === undefined) return null

  const running = status?.running ?? summary.running
  const unread = status?.completionUnread === true
  const failed = status?.completionFailed === true
  const hasDot = running || unread || failed
  const title = summary.displayTitle.trim() || (summary.blank ? t('session.new') : t('session.untitled'))
  const wsName = resolveTabWorkspaceName(summary, workspaceName, t('defaultWorkspace.title'))
  const tooltip = wsName && wsName !== title ? `${title} · ${wsName}` : title
  const hasAgentPreset = hasSessionAgentPreset(summary)
  const handleDragHover = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasSessionDrag(event.dataTransfer.types)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
    onDragOverTab(resolveSidebarDropSlot(event.currentTarget, index, event.clientX))
  }

  return (
    <div
      ref={(node) => { bindNode(id, node) }}
      role="tab"
      tabIndex={focusable ? 0 : -1}
      aria-selected={active}
      data-dsh-session-tab={id}
      data-active={active ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      data-drop-before={dropBefore ? 'true' : undefined}
      data-drop-after={dropAfter ? 'true' : undefined}
      data-agent-preset={hasAgentPreset ? 'true' : undefined}
      className={clsx(
        css.tab,
        active && css.tabActive,
        hasDot && css.hasDot,
        dragging && css.tabDragging,
        dropBefore && showDropBeam && css.tabDropBefore,
        dropAfter && showDropBeam && css.tabDropAfter,
      )}
      title={tooltip}
      onPointerDown={(event) => { onPointerDownTab(id, event) }}
      onDragStart={(event) => { event.preventDefault() }}
      onClick={() => { onSelect(id) }}
      onDragEnter={handleDragHover}
      onDragOver={handleDragHover}
      onDrop={(event) => {
        if (!hasSessionDrag(event.dataTransfer.types)) return
        event.preventDefault()
        event.stopPropagation()
        onDropTab(
          event.dataTransfer.getData(SESSION_DRAG_TYPE),
          resolveSidebarDropSlot(event.currentTarget, index, event.clientX),
        )
      }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault()
          onClose(id)
        }
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect(id)
          return
        }
        if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault()
          onClose(id)
        }
      }}
    >
      <SessionTabLeadingVisual id={id} hasAgentPreset={hasAgentPreset} renderSlot={renderSlot} />
      <span className={css.title}>{title}</span>
      <span className={css.trailing}>
        {hasDot && <span className={clsx(css.dot, running && !failed && css.dotRunning, failed && css.dotWarn)} aria-hidden="true" />}
        <button
          type="button"
          tabIndex={focusable ? 0 : -1}
          className={css.closeBtn}
          data-dsh-session-tab-close={id}
          aria-label={t('tabs.close')}
          title={t('tabs.close')}
          onPointerDown={(event) => { event.stopPropagation() }}
          onClick={(event) => {
            event.stopPropagation()
            onClose(id)
          }}
        >
          <IconCloseOutlineMedium size={12} />
        </button>
      </span>
    </div>
  )
})

interface SessionTabOverflowMenuProps {
  readonly open: boolean
  readonly tabIds: readonly SessionId[]
  readonly activeId: SessionId | undefined
  readonly useSessions: SessionTabBarProps['useSessions']
  readonly onSelect: (id: SessionId) => void
  readonly onClose: () => void
  readonly onToggle: () => void
  readonly t: SessionTabBarProps['t']
}

function SessionTabOverflowMenu({
  open, tabIds, activeId, useSessions, onSelect, onClose, onToggle, t,
}: SessionTabOverflowMenuProps) {
  // Keep the trigger mounted for keyboard focus, but skip list updates while the menu is closed.
  const byId = useSessions(s => open ? s.byId : undefined)
  const items = useMemo(() => (byId !== undefined ? tabIds.map((id) => {
    const summary = byId[id]
    const label = summary?.displayTitle.trim() || (summary?.blank ? t('session.new') : t('session.untitled'))
    return { id, label }
  }) : []), [tabIds, byId, t])
  const label = t('section.sessions')

  return (
    <Menu
      open={open}
      onClose={onClose}
      align="end"
      side="bottom"
      portal
      compact
      autoFocus
      selectedId={activeId}
      items={items}
      onSelect={(id) => {
        onClose()
        onSelect(id as SessionId)
      }}
      anchor={(
        <Tooltip label={label} side="bottom" delayMs={500} portal>
          <button
            type="button"
            className={css.overflowBtn}
            data-dsh-session-tabs-overflow=""
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={onToggle}
          >
            <IconChevronDownOutlineMedium size={14} />
          </button>
        </Tooltip>
      )}
    />
  )
}

/**
 * Multi-session window tab strip rendered in the desktop 40px top bar.
 */
export function SessionTabBar({
  useSessions,
  useMainSessionId,
  useWorkspaces,
  useSessionStatus,
  usePanelInfo,
  useRemoteAccess,
  renderSlot,
  openSession,
  startSession,
  focusConversation,
  t,
}: SessionTabBarProps) {
  const sessionIds = useSessions(s => s.ids, sameSessionIds)
  const sessionsPhase = useSessions(s => s.phase)
  const injectedMainId = (useMainSessionId ?? NOOP_MAIN_SESSION_HOOK)(id => id)
  const fallbackMainId = useSessions((s) => {
    if (useMainSessionId !== undefined) return undefined
    for (const id of s.ids) {
      if ((s.byId[id]?.retainedBy.mainView ?? 0) > 0) return id
    }
    return undefined
  })
  const currentId = useMainSessionId !== undefined ? injectedMainId : fallbackMainId
  const currentIsBlank = useSessions(s =>
    currentId === undefined ? true : s.byId[currentId]?.blank === true)

  const workspaces = useWorkspaces(s => s.items)
  const archivedIds = useWorkspaces(s => s.archivedSessionIds)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const canCreateSession = useRemoteAccess('session/create')

  const sessionIdSet = useMemo(() => new Set(sessionIds), [sessionIds])
  const sessionIdSetRef = useRef(sessionIdSet)
  sessionIdSetRef.current = sessionIdSet
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds])

  // O(1) sessionId -> workspace display title index (linked remote workspaces inherit their local title).
  const workspaceNameBySession = useMemo(() => {
    const localTitleById = new Map<string, string>()
    for (const ws of workspaces) {
      if (isRemoteWorkspace(ws)) continue
      const name = ws.title.trim() || workspaceTitleOf(ws.path)
      if (name) localTitleById.set(ws.workspaceId, name)
    }
    const map = new Map<SessionId, string>()
    for (const ws of workspaces) {
      const rawLinked = (ws as WorkspaceRemoteMetadata).linkedWorkspaceId
      const linkedName = isRemoteWorkspace(ws) && typeof rawLinked === 'string' && rawLinked.trim() !== ''
        ? localTitleById.get(rawLinked.trim())
        : undefined
      const name = linkedName ?? (ws.title.trim() || workspaceTitleOf(ws.path))
      if (!name) continue
      for (const sid of ws.sessionIds) {
        if (!map.has(sid)) map.set(sid, name)
      }
    }
    return map
  }, [workspaces])

  const [tabIds, setTabIds] = useState<SessionId[]>(() => readStoredTabs())
  // Stable React slot keys so in-place active-tab replacement (sidebar click)
  // rebinds SessionTabItem in place without unmounting/remounting 11 DOM nodes.
  const slotKeySeqRef = useRef(0)
  const slotKeyBySessionRef = useRef<Map<SessionId, string>>(new Map())
  const persistedTabIdsRef = useRef<readonly SessionId[]>(tabIds)
  useEffect(() => {
    if (persistedTabIdsRef.current === tabIds) return
    persistedTabIdsRef.current = tabIds
    for (const id of slotKeyBySessionRef.current.keys()) {
      if (!tabIds.includes(id)) slotKeyBySessionRef.current.delete(id)
    }
    persistTabs(tabIds)
  }, [tabIds])
  const closingIdRef = useRef<SessionId | null>(null)
  const emptyDraftRef = useRef<{ active: boolean; closedId: SessionId | undefined; draftId: SessionId | undefined }>({
    active: false,
    closedId: undefined,
    draftId: undefined,
  })
  const pendingNewTabRef = useRef<{ active: boolean; fromId: SessionId | undefined }>({
    active: false,
    fromId: undefined,
  })
  const lastActiveTabIdRef = useRef<SessionId | undefined>(undefined)
  const currentIdRef = useRef<SessionId | undefined>(currentId)
  currentIdRef.current = currentId
  const activePanelIdRef = useRef(activePanelId)
  activePanelIdRef.current = activePanelId
  const replacedInPlaceRef = useRef(false)
  // Holds replacement session ids until they land in `sessions.list` so an atomic
  // `dsh:session-replaced` swap is never pruned by a 1-tick list publication lag.
  const pendingReplacedIdsRef = useRef<Set<SessionId>>(new Set())
  const slotKeyFor = (id: SessionId): string => {
    let key = slotKeyBySessionRef.current.get(id)
    if (key === undefined) {
      key = `tab-slot-${++slotKeySeqRef.current}`
      slotKeyBySessionRef.current.set(id, key)
    }
    return key
  }
  const [sessionDragActive, setSessionDragActive] = useState(false)
  const sessionDragActiveRef = useRef(false)
  const [dragOverStrip, setDragOverStrip] = useState(false)
  const dragOverStripRef = useRef(false)
  dragOverStripRef.current = dragOverStrip
  const [draggingTabId, setDraggingTabId] = useState<SessionId | null>(null)
  const [dropSlotIndex, setDropSlotIndex] = useState<number | null>(null)
  const [exitingTabs, setExitingTabs] = useState<readonly ExitingTabGhost[]>([])
  const [overflowing, setOverflowing] = useState(false)
  const overflowingRef = useRef(false)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [focusedTabId, setFocusedTabId] = useState<SessionId | undefined>(undefined)
  const scrollStripRef = useRef<HTMLDivElement | null>(null)
  const newBtnRef = useRef<HTMLButtonElement | null>(null)
  const tabNodesRef = useRef<Map<SessionId, HTMLDivElement>>(new Map())
  const pendingFocusRef = useRef<SessionId | 'newBtn' | null>(null)
  const visibleTabIdsRef = useRef<readonly SessionId[]>([])
  const prevLeftsRef = useRef<Map<SessionId, number>>(new Map())
  const exitTimersRef = useRef<Map<string, number>>(new Map())
  const pointerDragRef = useRef<PointerTabDrag | null>(null)
  const autoScrollRafRef = useRef<number | null>(null)
  const transitionRestoreRafRef = useRef<number | null>(null)
  const transitionRestoreNodesRef = useRef<HTMLDivElement[]>([])
  const suppressClickRef = useRef(false)
  const suppressClickTimerRef = useRef<number | null>(null)
  const escapeSuppressAbortRef = useRef<AbortController | null>(null)
  const ghostSeqRef = useRef(0)

  const clearClickSuppression = useCallback(() => {
    escapeSuppressAbortRef.current?.abort()
    escapeSuppressAbortRef.current = null
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current)
      suppressClickTimerRef.current = null
    }
    suppressClickRef.current = false
  }, [])

  const bindTabNode = useCallback((id: SessionId, node: HTMLDivElement | null) => {
    if (node === null) tabNodesRef.current.delete(id)
    else tabNodesRef.current.set(id, node)
  }, [])

  useEffect(() => () => {
    pointerDragRef.current?.cleanup()
    clearClickSuppression()
    if (transitionRestoreRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(transitionRestoreRafRef.current)
      transitionRestoreRafRef.current = null
    }
    for (const node of transitionRestoreNodesRef.current) node.style.transition = ''
    transitionRestoreNodesRef.current = []
    for (const timer of exitTimersRef.current.values()) window.clearTimeout(timer)
    exitTimersRef.current.clear()
  }, [clearClickSuppression])

  useEffect(() => {
    const onDragStart = (event: DragEvent) => {
      if (event.dataTransfer && hasSessionDrag(event.dataTransfer.types)) {
        sessionDragActiveRef.current = true
        setSessionDragActive(true)
      }
    }
    const endSessionDrag = () => {
      if (!sessionDragActiveRef.current && !dragOverStripRef.current) return
      sessionDragActiveRef.current = false
      setSessionDragActive(false)
      setDragOverStrip(false)
      setDropSlotIndex(null)
    }
    const onMouseMove = (event: MouseEvent) => {
      if (event.buttons === 0) endSessionDrag()
    }
    document.addEventListener('dragstart', onDragStart)
    document.addEventListener('dragend', endSessionDrag)
    document.addEventListener('drop', endSessionDrag)
    document.addEventListener('mousemove', onMouseMove)
    return () => {
      document.removeEventListener('dragstart', onDragStart)
      document.removeEventListener('dragend', endSessionDrag)
      document.removeEventListener('drop', endSessionDrag)
      document.removeEventListener('mousemove', onMouseMove)
    }
  }, [])

  useEffect(() => {
    const onSessionsPurged = (event: Event) => {
      const detail = (event as CustomEvent<{ predicate?: (id: SessionId) => boolean; prefix?: string } | undefined>).detail
      const match = typeof detail?.predicate === 'function'
        ? detail.predicate
        : typeof detail?.prefix === 'string' && detail.prefix.length > 0
          ? (id: SessionId) => String(id).startsWith(detail.prefix!)
          : null
      if (match === null) return
      if (lastActiveTabIdRef.current !== undefined && match(lastActiveTabIdRef.current)) {
        lastActiveTabIdRef.current = undefined
      }
      if (closingIdRef.current !== null && match(closingIdRef.current)) {
        closingIdRef.current = null
      }
      if (emptyDraftRef.current.closedId !== undefined && match(emptyDraftRef.current.closedId)) {
        emptyDraftRef.current = { active: false, closedId: undefined, draftId: undefined }
      }
      if (pendingNewTabRef.current.fromId !== undefined && match(pendingNewTabRef.current.fromId)) {
        pendingNewTabRef.current = { active: false, fromId: undefined }
      }
      for (const id of [...pendingReplacedIdsRef.current]) {
        if (match(id)) pendingReplacedIdsRef.current.delete(id)
      }
      setFocusedTabId(prev => (prev !== undefined && match(prev) ? undefined : prev))
      setTabIds((prev) => {
        const next = prev.filter(id => !match(id))
        if (next.length === prev.length) return prev
        return next
      })
    }
    window.addEventListener(SESSIONS_PURGED_EVENT, onSessionsPurged)
    return () => { window.removeEventListener(SESSIONS_PURGED_EVENT, onSessionsPurged) }
  }, [])

  useEffect(() => {
    const onSessionReplaced = (event: Event) => {
      const detail = (event as CustomEvent<{
        fromId?: SessionId
        toId?: SessionId
        activate?: boolean
        handledByWorkspace?: boolean
      } | undefined>).detail
      const fromId = typeof detail?.fromId === 'string' && detail.fromId.length > 0 ? detail.fromId : undefined
      const toId = typeof detail?.toId === 'string' && detail.toId.length > 0 ? detail.toId : undefined
      if (fromId === undefined || toId === undefined) return

      const wasCurrent = currentIdRef.current === fromId
      const shouldActivate = detail?.activate === true || wasCurrent
      if (closingIdRef.current === fromId) closingIdRef.current = null
      if (emptyDraftRef.current.closedId === fromId) emptyDraftRef.current.closedId = toId
      if (emptyDraftRef.current.draftId === fromId) emptyDraftRef.current.draftId = toId
      if (shouldActivate) {
        emptyDraftRef.current = { active: false, closedId: undefined, draftId: undefined }
      }
      if (pendingNewTabRef.current.fromId === fromId) pendingNewTabRef.current.fromId = toId
      if (lastActiveTabIdRef.current === fromId) lastActiveTabIdRef.current = toId
      setFocusedTabId(prev => (prev === fromId ? toId : prev))

      if (fromId !== toId) {
        pendingReplacedIdsRef.current.delete(fromId)
        if (!sessionIdSetRef.current.has(toId)) {
          pendingReplacedIdsRef.current.add(toId)
        }
        setTabIds((prev) => {
          const next = replaceTabId(prev, fromId, toId)
          if (next === undefined) return prev
          if (!slotKeyBySessionRef.current.has(toId)) {
            const existingKey = slotKeyBySessionRef.current.get(fromId)
            if (existingKey !== undefined) {
              slotKeyBySessionRef.current.set(toId, existingKey)
            }
          }
          slotKeyBySessionRef.current.delete(fromId)
          replacedInPlaceRef.current = true
          return next
        })
      }

      if (detail?.handledByWorkspace !== true && shouldActivate) {
        if (detail?.activate === true && activePanelIdRef.current !== null) focusConversation()
        if (currentIdRef.current !== toId) openSession(toId)
      }
    }
    window.addEventListener(SESSION_REPLACED_EVENT, onSessionReplaced)
    return () => { window.removeEventListener(SESSION_REPLACED_EVENT, onSessionReplaced) }
  }, [focusConversation, openSession])

  useEffect(() => {
    if (closingIdRef.current !== null && currentId !== closingIdRef.current) {
      closingIdRef.current = null
    }
    const draftState = emptyDraftRef.current
    const newTabState = pendingNewTabRef.current
    let stayEmptyDraft = false
    let appendCurrentAsNewTab = false
    let waitingForNewTab = false
    if (currentId !== undefined && closingIdRef.current !== currentId) {
      if (draftState.active) {
        if (currentId === draftState.closedId) {
          // Still waiting for startSession() to leave the closed session.
          stayEmptyDraft = true
        } else {
          if (draftState.draftId === undefined && currentIsBlank) {
            draftState.draftId = currentId
            draftState.closedId = undefined
          }
          if (draftState.draftId === currentId && currentIsBlank) {
            stayEmptyDraft = true
          } else {
            // User sent a message on the draft or switched to a real session.
            draftState.active = false
            draftState.closedId = undefined
            draftState.draftId = undefined
          }
        }
      }
      if (!stayEmptyDraft && newTabState.active) {
        if (currentId !== newTabState.fromId) {
          newTabState.active = false
          newTabState.fromId = undefined
          appendCurrentAsNewTab = true
        } else {
          waitingForNewTab = true
        }
      }
    }
    for (const id of [...pendingReplacedIdsRef.current]) {
      if (sessionIdSet.has(id)) pendingReplacedIdsRef.current.delete(id)
    }
    setTabIds((prev) => {
      let next = prev.filter((id) => {
        if (!sessionIdSet.has(id)) return sessionsPhase !== 'ready' || pendingReplacedIdsRef.current.has(id)
        return !archivedSet.has(id) || id === currentId
      })
      if (currentId !== undefined && closingIdRef.current !== currentId) {
        if (stayEmptyDraft) {
          if (prev.length === 0) return prev
          return []
        }
        if (appendCurrentAsNewTab) {
          if (!next.includes(currentId)) {
            next = [...next, currentId].slice(-MAX_TABS)
          }
        } else if (waitingForNewTab) {
          // Still waiting for startSession() triggered by '+' to switch away from fromId.
        } else if (next.includes(currentId)) {
          // Already open in top bar: activate without duplicating.
        } else if (next.length === 0) {
          next = [currentId]
        } else {
          // Clicking a sidebar conversation replaces the active tab in place instead of spawning extra tabs.
          const replaceAt = lastActiveTabIdRef.current !== undefined
            ? next.indexOf(lastActiveTabIdRef.current)
            : -1
          const targetIndex = replaceAt >= 0 ? replaceAt : 0
          const replacedId = next[targetIndex]
          if (replacedId !== undefined && replacedId !== currentId) {
            const existingKey = slotKeyBySessionRef.current.get(replacedId)
            if (existingKey !== undefined) {
              slotKeyBySessionRef.current.delete(replacedId)
              slotKeyBySessionRef.current.set(currentId, existingKey)
            }
            replacedInPlaceRef.current = true
          }
          next = next.map((id, index) => (index === targetIndex ? currentId : id))
        }
      }
      if (next.length === prev.length && next.every((id, index) => id === prev[index])) return prev
      return next
    })
    if (currentId !== undefined && !emptyDraftRef.current.active) {
      lastActiveTabIdRef.current = currentId
    }
  }, [sessionIdSet, sessionsPhase, archivedSet, currentId, currentIsBlank])

  const visibleTabIds = useMemo(
    () => tabIds.filter(id => sessionIdSet.has(id)),
    [tabIds, sessionIdSet],
  )
  visibleTabIdsRef.current = visibleTabIds

  const defaultFocusableId = useMemo<SessionId | undefined>(() => {
    if (activePanelId === null && currentId !== undefined && visibleTabIds.includes(currentId)) {
      return currentId
    }
    const lastActive = lastActiveTabIdRef.current
    if (lastActive !== undefined && visibleTabIds.includes(lastActive)) {
      return lastActive
    }
    return visibleTabIds[0]
  }, [activePanelId, currentId, visibleTabIds])

  const focusableTabId = focusedTabId !== undefined && visibleTabIds.includes(focusedTabId)
    ? focusedTabId
    : defaultFocusableId

  useEffect(() => {
    setFocusedTabId(undefined)
  }, [currentId])

  useLayoutEffect(() => {
    const target = pendingFocusRef.current
    if (target === null) return
    pendingFocusRef.current = null
    if (target === 'newBtn') {
      newBtnRef.current?.focus()
      return
    }
    const node = tabNodesRef.current.get(target)
    if (node !== undefined) {
      node.focus()
      if (typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ behavior: motionDisabled() ? 'auto' : 'smooth', inline: 'nearest', block: 'nearest' })
      }
      return
    }
    newBtnRef.current?.focus()
  }, [visibleTabIds])

  const pendingFlipRef = useRef(false)
  const stripObserver = useRef<ResizeObserver | null>(null)
  const measureStrip = useCallback((animateFlip: boolean) => {
    const el = scrollStripRef.current
    if (el === null) {
      if (overflowingRef.current) {
        overflowingRef.current = false
        setOverflowing(false)
        setOverflowOpen(false)
      }
      return
    }
    const visible = visibleTabIdsRef.current
    const width = el.clientWidth
    const next = el.scrollWidth > width + 2
    const lefts = new Map<SessionId, number>()
    const active = activePanelIdRef.current === null ? currentIdRef.current : undefined
    let activeWidth = 0
    for (const id of visible) {
      const node = tabNodesRef.current.get(id)
      if (node === undefined) continue
      const tabWidth = node.offsetWidth
      if (tabWidth > 0) lefts.set(id, node.offsetLeft)
      if (id === active) activeWidth = tabWidth
    }
    // Sidebar and overflow selections reveal the tab without scrolling the whole application.
    const left = active === undefined ? undefined : lefts.get(active)
    if (next && width > 0 && left !== undefined) {
      const right = left + activeWidth
      if (left < el.scrollLeft) el.scrollLeft = left
      else if (right > el.scrollLeft + width) el.scrollLeft = right - width
    }
    if (animateFlip && !motionDisabled()) {
      for (const [id, left] of lefts) {
        const previous = prevLeftsRef.current.get(id)
        const node = tabNodesRef.current.get(id)
        if (previous === undefined || typeof node?.animate !== 'function') continue
        const dx = previous - left
        if (Math.abs(dx) >= 1 && Math.abs(dx) < 400) {
          node.animate(
            [{ transform: `translateX(${dx}px)` }, { transform: 'none' }],
            { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
          )
        }
      }
    }
    prevLeftsRef.current = lefts
    if (overflowingRef.current !== next) {
      overflowingRef.current = next
      setOverflowing(next)
      if (!next) setOverflowOpen(false)
    }
  }, [])
  const onResize = useCallback(() => {
    const animate = pendingFlipRef.current
    pendingFlipRef.current = false
    measureStrip(animate)
  }, [measureStrip])

  useLayoutEffect(() => {
    const el = scrollStripRef.current
    if (el === null) return
    pendingFlipRef.current = !replacedInPlaceRef.current
    replacedInPlaceRef.current = false
    if (typeof ResizeObserver === 'undefined') {
      onResize()
      window.addEventListener('resize', onResize)
      return () => { window.removeEventListener('resize', onResize) }
    }
    // Re-arm the same observer to get a post-layout report even if the strip
    // width didn't change, e.g. when selecting a tab from the overflow menu.
    stripObserver.current ??= new ResizeObserver(onResize)
    const observer = stripObserver.current
    observer.observe(el)
    return () => { observer.disconnect() }
  }, [visibleTabIds, activePanelId, currentId, onResize])

  const handleSelect = useCallback((id: SessionId) => {
    emptyDraftRef.current = { active: false, closedId: undefined, draftId: undefined }
    pendingNewTabRef.current = { active: false, fromId: undefined }
    lastActiveTabIdRef.current = id
    setFocusedTabId(undefined)
    startTransition(() => {
      if (activePanelIdRef.current !== null) focusConversation()
      if (id !== currentIdRef.current) openSession(id)
    })
  }, [focusConversation, openSession])

  const handleClose = useCallback((id: SessionId) => {
    pendingReplacedIdsRef.current.delete(id)
    if (pointerDragRef.current !== null) {
      pointerDragRef.current.cleanup()
      setDraggingTabId(null)
      setDropSlotIndex(null)
    }
    const closingNode = tabNodesRef.current.get(id)
    const shouldRestoreFocus = closingNode !== undefined && closingNode.contains(document.activeElement)
    if (shouldRestoreFocus) {
      const visible = visibleTabIdsRef.current
      const visibleIdx = visible.indexOf(id)
      const remaining = visible.filter(item => item !== id)
      const focusTarget = (visibleIdx > 0 ? remaining[visibleIdx - 1] : undefined) ?? remaining[0]
      setFocusedTabId(focusTarget)
      pendingFocusRef.current = focusTarget ?? 'newBtn'
    }
    if (!motionDisabled()) {
      const node = tabNodesRef.current.get(id)
      if (node !== undefined && node.offsetWidth > 0) {
        const titleEl = node.querySelector<HTMLElement>(`.${css.title}`)
        const key = `${id}-${++ghostSeqRef.current}`
        const ghost: ExitingTabGhost = {
          key,
          id,
          left: node.offsetLeft,
          top: node.offsetTop,
          width: node.offsetWidth,
          height: node.offsetHeight,
          title: titleEl?.textContent ?? '',
          hasAgentPreset: node.dataset.agentPreset === 'true',
          active: node.dataset.active === 'true',
        }
        setExitingTabs(prev => [...prev, ghost])
        exitTimersRef.current.set(key, window.setTimeout(() => {
          exitTimersRef.current.delete(key)
          setExitingTabs(prev => prev.filter(item => item.key !== key))
        }, TAB_EXIT_MS))
      }
    }
    setTabIds((prev) => {
      const idx = prev.indexOf(id)
      if (idx === -1) return prev
      const next = prev.filter(item => item !== id)
      if (next.length === 0) {
        emptyDraftRef.current = { active: true, closedId: id, draftId: undefined }
        pendingNewTabRef.current = { active: false, fromId: undefined }
        lastActiveTabIdRef.current = undefined
        closingIdRef.current = id
        queueMicrotask(() => {
          if (activePanelIdRef.current !== null) focusConversation()
          startSession()
        })
        return next
      }
      if (id === currentIdRef.current) {
        closingIdRef.current = id
        const fallback = next[Math.max(0, idx - 1)] ?? next[0]
        if (fallback !== undefined) {
          lastActiveTabIdRef.current = fallback
          queueMicrotask(() => { openSession(fallback) })
        }
      }
      return next
    })
  }, [focusConversation, openSession, startSession])

  const handleNewTab = useCallback(() => {
    emptyDraftRef.current = { active: false, closedId: undefined, draftId: undefined }
    pendingNewTabRef.current = { active: true, fromId: currentIdRef.current }
    if (activePanelIdRef.current !== null) focusConversation()
    startSession()
  }, [focusConversation, startSession])

  const acceptDraggedSession = useCallback((rawId: string, insertIndex: number | null) => {
    const draggedId = rawId.trim() as SessionId
    sessionDragActiveRef.current = false
    setSessionDragActive(false)
    setDragOverStrip(false)
    setDropSlotIndex(null)
    if (!draggedId || !sessionIdSet.has(draggedId)) return
    emptyDraftRef.current = { active: false, closedId: undefined, draftId: undefined }
    pendingNewTabRef.current = { active: false, fromId: undefined }
    setTabIds((prev) => {
      const visible = visibleTabIdsRef.current
      const without = prev.filter(id => id !== draggedId)
      let pos: number
      if (insertIndex === null || insertIndex >= visible.length) {
        pos = without.length
      } else {
        const clampedSlot = Math.max(0, insertIndex)
        const anchorId = visible[clampedSlot]
        if (anchorId === draggedId) {
          const existingIdx = prev.indexOf(draggedId)
          pos = existingIdx >= 0 ? Math.min(existingIdx, without.length) : without.length
        } else if (anchorId !== undefined) {
          const anchorPos = without.indexOf(anchorId)
          pos = anchorPos >= 0 ? anchorPos : without.length
        } else {
          pos = without.length
        }
      }
      let next = [...without.slice(0, pos), draggedId, ...without.slice(pos)]
      if (next.length > MAX_TABS) {
        next = pos >= MAX_TABS ? next.slice(next.length - MAX_TABS) : next.slice(0, MAX_TABS)
      }
      if (sameSessionIds(prev, next)) return prev
      return next
    })
    lastActiveTabIdRef.current = draggedId
    if (activePanelIdRef.current !== null) focusConversation()
    if (draggedId !== currentIdRef.current) openSession(draggedId)
  }, [focusConversation, openSession, sessionIdSet])

  const handleDragOverTab = useCallback((slotIndex: number) => {
    setDragOverStrip(true)
    setDropSlotIndex(prev => (prev === slotIndex ? prev : slotIndex))
  }, [])

  const handleTabPointerDown = useCallback((id: SessionId, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || pointerDragRef.current !== null) return
    clearClickSuppression()
    if (visibleTabIdsRef.current.length < 2) return
    const element = event.currentTarget
    const strip = scrollStripRef.current
    const rawPointerId = event.pointerId
    const pointerId = typeof rawPointerId === 'number' ? rawPointerId : 0
    const controller = new AbortController()
    const { signal } = controller
    const measuredWidth = element.offsetWidth > 0 ? element.offsetWidth : element.getBoundingClientRect().width
    const slotStep = measuredWidth > 0 ? measuredWidth + TAB_GAP_PX : 0

    const stopAutoScroll = (): void => {
      if (autoScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(autoScrollRafRef.current)
      }
      autoScrollRafRef.current = null
    }

    const releaseCapture = (): void => {
      if (typeof rawPointerId !== 'number') return
      try {
        if (typeof element.hasPointerCapture === 'function' && element.hasPointerCapture(rawPointerId)) {
          element.releasePointerCapture(rawPointerId)
        }
      } catch {
        // Ignore synthetic/jsdom pointer capture errors.
      }
    }

    const clearSiblingTransforms = (suppressTransition: boolean): void => {
      if (drag.displacedSiblings.size === 0) return
      const restored: HTMLDivElement[] = []
      for (const siblingId of drag.displacedSiblings.keys()) {
        const siblingNode = tabNodesRef.current.get(siblingId)
        if (siblingNode === undefined) continue
        if (suppressTransition) {
          siblingNode.style.transition = 'none'
          restored.push(siblingNode)
        }
        siblingNode.style.transform = ''
      }
      drag.displacedSiblings.clear()
      if (suppressTransition && restored.length > 0) {
        if (transitionRestoreRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(transitionRestoreRafRef.current)
          for (const prevNode of transitionRestoreNodesRef.current) prevNode.style.transition = ''
        }
        transitionRestoreNodesRef.current = restored
        if (typeof requestAnimationFrame === 'function') {
          transitionRestoreRafRef.current = requestAnimationFrame(() => {
            transitionRestoreRafRef.current = null
            for (const node of transitionRestoreNodesRef.current) node.style.transition = ''
            transitionRestoreNodesRef.current = []
          })
        } else {
          for (const node of restored) node.style.transition = ''
          transitionRestoreNodesRef.current = []
        }
      }
    }

    const detach = (suppressSiblingTransition = false): void => {
      stopAutoScroll()
      controller.abort()
      releaseCapture()
      clearSiblingTransforms(suppressSiblingTransition)
      element.style.transform = ''
      if (pointerDragRef.current === drag) {
        pointerDragRef.current = null
      }
    }

    const armClickSuppression = (): void => {
      suppressClickRef.current = true
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current)
      }
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickRef.current = false
        suppressClickTimerRef.current = null
      }, 0)
    }

    const armEscapeClickSuppression = (): void => {
      clearClickSuppression()
      suppressClickRef.current = true
      const escapeController = new AbortController()
      escapeSuppressAbortRef.current = escapeController
      const onEscapeRelease = (ev: PointerEvent): void => {
        if ((typeof ev.pointerId === 'number' ? ev.pointerId : 0) !== pointerId) return
        escapeController.abort()
        if (escapeSuppressAbortRef.current === escapeController) {
          escapeSuppressAbortRef.current = null
        }
        armClickSuppression()
      }
      window.addEventListener('pointerup', onEscapeRelease, { signal: escapeController.signal })
      window.addEventListener('pointercancel', onEscapeRelease, { signal: escapeController.signal })
      window.addEventListener('blur', () => { clearClickSuppression() }, { signal: escapeController.signal })
    }

    const cancelDrag = (mode: 'none' | 'immediate' | 'escape'): void => {
      const wasStarted = drag.started
      if (wasStarted) {
        if (mode === 'escape') armEscapeClickSuppression()
        else if (mode === 'immediate') armClickSuppression()
      }
      detach(false)
      if (wasStarted) {
        setDraggingTabId(null)
        setDropSlotIndex(null)
      }
    }

    const applyVisualTransform = (): void => {
      if (motionDisabled()) {
        drag.currentDx = 0
        element.style.transform = ''
        return
      }
      const stripEl = scrollStripRef.current
      const scrollDelta = (stripEl?.scrollLeft ?? drag.startScrollLeft) - drag.startScrollLeft
      let dx = (drag.lastClientX - drag.startX) + scrollDelta
      if (stripEl !== null && stripEl.scrollWidth > 0 && drag.startWidth > 0) {
        const minDx = Math.min(0, 2 - drag.startOffsetLeft)
        const maxDx = Math.max(0, stripEl.scrollWidth - 2 - (drag.startOffsetLeft + drag.startWidth))
        dx = Math.max(minDx, Math.min(maxDx, dx))
      }
      drag.currentDx = dx
      element.style.transform = dx === 0 ? '' : `translateX(${dx}px)`
    }

    const applySiblingDisplacements = (visible: readonly SessionId[], targetVisibleIndex: number): void => {
      if (motionDisabled() || drag.slotStep <= 0) {
        clearSiblingTransforms(false)
        return
      }
      const fromIndex = visible.indexOf(id)
      if (fromIndex === -1) return
      const nextDisplaced = new Map<SessionId, number>()
      visible.forEach((tabId, index) => {
        if (tabId === id) return
        let shift = 0
        if (targetVisibleIndex > fromIndex && index > fromIndex && index <= targetVisibleIndex) {
          shift = -drag.slotStep
        } else if (targetVisibleIndex < fromIndex && index >= targetVisibleIndex && index < fromIndex) {
          shift = drag.slotStep
        }
        const node = tabNodesRef.current.get(tabId)
        if (node === undefined) return
        if (shift !== 0) {
          nextDisplaced.set(tabId, shift)
          if (drag.displacedSiblings.get(tabId) !== shift) {
            node.style.transform = `translateX(${shift}px)`
          }
        } else if (drag.displacedSiblings.has(tabId)) {
          node.style.transform = ''
        }
      })
      for (const prevId of drag.displacedSiblings.keys()) {
        if (!nextDisplaced.has(prevId)) {
          const prevNode = tabNodesRef.current.get(prevId)
          if (prevNode !== undefined) prevNode.style.transform = ''
        }
      }
      drag.displacedSiblings.clear()
      for (const [tabId, shift] of nextDisplaced) {
        drag.displacedSiblings.set(tabId, shift)
      }
    }

    const syncDropTarget = (): boolean => {
      const visible = visibleTabIdsRef.current
      if (visible.length < 2 || !visible.includes(id)) {
        cancelDrag('immediate')
        return false
      }
      const { targetVisibleIndex, dropSlotIndex: nextSlot } = resolvePointerDropTarget(
        visible,
        id,
        tabNodesRef.current,
        scrollStripRef.current,
        drag.lastClientX,
      )
      drag.targetVisibleIndex = targetVisibleIndex
      applySiblingDisplacements(visible, targetVisibleIndex)
      setDropSlotIndex(prev => (prev === nextSlot ? prev : nextSlot))
      return true
    }

    const stepAutoScroll = (): void => {
      autoScrollRafRef.current = null
      if (pointerDragRef.current !== drag || !drag.started) return
      const stripEl = scrollStripRef.current
      if (stripEl === null) return
      const delta = computeAutoScrollDelta(stripEl, drag.lastClientX)
      if (delta === 0) return
      const prevScrollLeft = stripEl.scrollLeft
      stripEl.scrollLeft += delta
      if (stripEl.scrollLeft === prevScrollLeft) return
      applyVisualTransform()
      if (!syncDropTarget()) return
      if (typeof requestAnimationFrame === 'function') {
        autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll)
      }
    }

    const ensureAutoScroll = (): void => {
      if (autoScrollRafRef.current !== null || typeof requestAnimationFrame !== 'function') return
      const stripEl = scrollStripRef.current
      if (stripEl === null || computeAutoScrollDelta(stripEl, drag.lastClientX) === 0) return
      autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll)
    }

    const drag: PointerTabDrag = {
      id,
      pointerId,
      element,
      startX: event.clientX,
      startY: event.clientY,
      startScrollLeft: strip?.scrollLeft ?? 0,
      startOffsetLeft: element.offsetLeft,
      startWidth: element.offsetWidth,
      slotStep,
      started: false,
      lastClientX: event.clientX,
      currentDx: 0,
      targetVisibleIndex: null,
      displacedSiblings: new Map(),
      cleanup: () => { detach(false) },
    }
    pointerDragRef.current = drag

    const matchesPointer = (ev: PointerEvent): boolean => (
      (typeof ev.pointerId === 'number' ? ev.pointerId : 0) === pointerId
    )

    window.addEventListener('pointermove', (moveEvent) => {
      if (!matchesPointer(moveEvent) || pointerDragRef.current !== drag) return
      drag.lastClientX = moveEvent.clientX
      if (!drag.started) {
        const distance = Math.hypot(moveEvent.clientX - drag.startX, moveEvent.clientY - drag.startY)
        if (distance < DRAG_THRESHOLD_PX) return
        drag.started = true
        if (typeof rawPointerId === 'number') {
          try {
            if (typeof element.setPointerCapture === 'function') {
              element.setPointerCapture(rawPointerId)
            }
          } catch {
            // Ignore synthetic/jsdom pointer capture errors.
          }
        }
        setDraggingTabId(id)
      }
      moveEvent.preventDefault()
      applyVisualTransform()
      if (syncDropTarget()) ensureAutoScroll()
    }, { signal })

    window.addEventListener('pointerup', (upEvent) => {
      if (!matchesPointer(upEvent) || pointerDragRef.current !== drag) return
      if (!drag.started) {
        detach(false)
        return
      }
      drag.lastClientX = upEvent.clientX
      if (!syncDropTarget()) return
      const finalTarget = drag.targetVisibleIndex
      const finalDx = drag.currentDx
      const currentVisible = visibleTabIdsRef.current
      const fromIndex = currentVisible.indexOf(id)
      const willReorder = finalTarget !== null && finalTarget !== fromIndex
      if (willReorder) {
        const stripEl = scrollStripRef.current
        const stripRect = stripEl?.getBoundingClientRect()
        const hasStripBox = stripEl !== null && stripRect !== undefined && stripRect.width > 0
        const recordLiveLeft = (tabId: SessionId, node: HTMLDivElement, fallbackDx: number): void => {
          if (hasStripBox && node.offsetWidth > 0) {
            const liveLeft = node.getBoundingClientRect().left - stripRect.left - stripEl.clientLeft + stripEl.scrollLeft
            prevLeftsRef.current.set(tabId, liveLeft)
            return
          }
          const baseLeft = prevLeftsRef.current.get(tabId) ?? (node.offsetLeft > 0 ? node.offsetLeft : undefined)
          if (baseLeft !== undefined && fallbackDx !== 0) {
            prevLeftsRef.current.set(tabId, baseLeft + fallbackDx)
          }
        }
        recordLiveLeft(id, element, finalDx)
        for (const [sibId, sibDx] of drag.displacedSiblings) {
          const sibNode = tabNodesRef.current.get(sibId)
          if (sibNode !== undefined) recordLiveLeft(sibId, sibNode, sibDx)
        }
      }
      armClickSuppression()
      detach(willReorder)
      setDraggingTabId(null)
      setDropSlotIndex(null)
      if (willReorder) {
        setTabIds((prev) => {
          const next = reorderTabIds(prev, visibleTabIdsRef.current, id, finalTarget)
          if (next === null) return prev
          return next
        })
      } else if (finalDx !== 0 && !motionDisabled() && typeof element.animate === 'function') {
        element.animate(
          [{ transform: `translateX(${finalDx}px)` }, { transform: 'none' }],
          { duration: 140, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
      }
    }, { signal })

    window.addEventListener('pointercancel', (cancelEvent) => {
      if (!matchesPointer(cancelEvent) || pointerDragRef.current !== drag) return
      cancelDrag('immediate')
    }, { signal })

    window.addEventListener('keydown', (keyEvent) => {
      if (keyEvent.key !== 'Escape' || pointerDragRef.current !== drag || !drag.started) return
      keyEvent.preventDefault()
      keyEvent.stopPropagation()
      cancelDrag('escape')
    }, { signal, capture: true })

    window.addEventListener('blur', () => {
      if (pointerDragRef.current !== drag) return
      cancelDrag('immediate')
    }, { signal })
  }, [clearClickSuppression])

  const handleTabListKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    const visible = visibleTabIdsRef.current
    if (visible.length === 0) return
    const tabEl = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-dsh-session-tab]')
    const currentTabId = tabEl?.getAttribute('data-dsh-session-tab') as SessionId | null
    const currentIndex = currentTabId !== null ? visible.indexOf(currentTabId) : -1
    let nextIndex: number
    if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = visible.length - 1
    } else if (event.key === 'ArrowRight') {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % visible.length
    } else {
      nextIndex = currentIndex < 0 ? visible.length - 1 : (currentIndex - 1 + visible.length) % visible.length
    }
    const nextId = visible[nextIndex]
    if (nextId === undefined) return
    event.preventDefault()
    setFocusedTabId(nextId)
    const node = tabNodesRef.current.get(nextId)
    if (node !== undefined) {
      node.focus()
      if (typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ behavior: motionDisabled() ? 'auto' : 'smooth', inline: 'nearest', block: 'nearest' })
      }
    }
  }, [])

  const handleTabListBlur = useCallback((event: FocusEvent<HTMLDivElement>) => {
    if (pendingFocusRef.current !== null) return
    if (!event.currentTarget.contains(event.relatedTarget)) {
      setFocusedTabId(undefined)
    }
  }, [])

  const handleBarDragHover = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasSessionDrag(event.dataTransfer.types)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
    if (!dragOverStrip) setDragOverStrip(true)
    const nextSlot = resolveBarDropSlot(
      visibleTabIdsRef.current,
      tabNodesRef.current,
      scrollStripRef.current,
      event.clientX,
    )
    setDropSlotIndex(prev => (prev === nextSlot ? prev : nextSlot))
  }

  return (
    <div
      className={clsx(
        css.bar,
        visibleTabIds.length === 0 && css.stripEmpty,
        dragOverStrip && css.stripDragOver,
      )}
      data-dsh-session-tabs=""
      data-empty={visibleTabIds.length === 0 ? 'true' : undefined}
      data-session-drag-active={sessionDragActive ? 'true' : undefined}
      onDragEnter={handleBarDragHover}
      onDragOver={handleBarDragHover}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragOverStrip(false)
          setDropSlotIndex(null)
        }
      }}
      onDrop={(event) => {
        if (!hasSessionDrag(event.dataTransfer.types)) return
        event.preventDefault()
        event.stopPropagation()
        const id = event.dataTransfer.getData(SESSION_DRAG_TYPE)
        const slot = dropSlotIndex ?? resolveBarDropSlot(
          visibleTabIdsRef.current,
          tabNodesRef.current,
          scrollStripRef.current,
          event.clientX,
        )
        acceptDraggedSession(id, slot)
      }}
    >
      <div
        ref={scrollStripRef}
        className={clsx(css.strip, draggingTabId !== null && css.stripDragging)}
        role="tablist"
        aria-label={t('section.sessions')}
        onClickCapture={(event) => {
          if (!suppressClickRef.current) return
          clearClickSuppression()
          event.preventDefault()
          event.stopPropagation()
        }}
        onKeyDown={handleTabListKeyDown}
        onBlur={handleTabListBlur}
      >
        {visibleTabIds.map((id, index) => (
          <SessionTabItem
            key={slotKeyFor(id)}
            id={id}
            index={index}
            active={activePanelId === null && id === currentId}
            focusable={id === focusableTabId}
            dragging={draggingTabId === id}
            dropBefore={dropSlotIndex === index}
            dropAfter={index === visibleTabIds.length - 1 && dropSlotIndex === visibleTabIds.length}
            showDropBeam={draggingTabId === null || motionDisabled()}
            workspaceName={workspaceNameBySession.get(id)}
            renderSlot={renderSlot}
            useSessions={useSessions}
            useSessionStatus={useSessionStatus}
            bindNode={bindTabNode}
            onSelect={handleSelect}
            onClose={handleClose}
            onPointerDownTab={handleTabPointerDown}
            onDragOverTab={handleDragOverTab}
            onDropTab={acceptDraggedSession}
            t={t}
          />
        ))}
        {exitingTabs.map(ghost => (
          <div
            key={ghost.key}
            aria-hidden="true"
            data-dsh-session-tab-closing={ghost.id}
            className={clsx(css.tab, css.tabClosing, ghost.active && css.tabActive)}
            style={{ left: ghost.left, top: ghost.top, width: ghost.width, height: ghost.height }}
          >
            <SessionTabLeadingVisual id={ghost.id} hasAgentPreset={ghost.hasAgentPreset} renderSlot={renderSlot} />
            <span className={css.title}>{ghost.title}</span>
          </div>
        ))}
      </div>
      {visibleTabIds.length > 0 && (canCreateSession || (overflowing && visibleTabIds.length > 1)) && (
        <div className={css.actions}>
          {canCreateSession && (
            <Tooltip label={t('session.new.label')} side="bottom" delayMs={500} portal>
              <button
                ref={newBtnRef}
                type="button"
                className={css.newBtn}
                data-dsh-session-tab-new=""
                aria-label={t('session.new.label')}
                onClick={handleNewTab}
              >
                <IconPlusOutlineMedium size={16} />
              </button>
            </Tooltip>
          )}
          {overflowing && visibleTabIds.length > 1 && (
            <SessionTabOverflowMenu
              open={overflowOpen}
              tabIds={visibleTabIds}
              activeId={activePanelId === null ? currentId : undefined}
              useSessions={useSessions}
              onSelect={handleSelect}
              onClose={() => { setOverflowOpen(false) }}
              onToggle={() => { setOverflowOpen(prev => !prev) }}
              t={t}
            />
          )}
        </div>
      )}
    </div>
  )
}
