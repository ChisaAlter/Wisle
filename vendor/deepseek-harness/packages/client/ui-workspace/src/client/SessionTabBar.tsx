/**
 * Multi-session top tab bar hosted in the desktop 40px global titlebar
 * (`shell.titlebar.tabs`). Tracks open sessions across switches, shows
 * workspace monogram badges and status dots, and isolates per-tab state inside
 * `React.memo(SessionTabItem)` with an O(1) workspace lookup Map so streaming
 * updates on one session never re-render sibling tabs.
 */
import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'
import clsx from 'clsx'
import {
  IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconPlusOutlineRegular, Menu, minimalModeActive, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import css from './SessionTabBar.module.css'

const STORAGE_KEY = 'dsh.desktop.sessionTabs.v1'
const SESSION_DRAG_TYPE = 'application/x-dsh-session'
const MAX_TABS = 16

const TONE_CLASSES = [
  css.tone0,
  css.tone1,
  css.tone2,
  css.tone3,
  css.tone4,
] as const

export interface SessionTabBarInjected {
  openSession: (sessionId: SessionId) => void
  startSession: () => void
  focusConversation: () => void
}

export type SessionTabBarProps =
  & PropsRuntime<'shell.titlebar.tabs'>
  & InjectFace<SessionTabBarInjected>
  & PropsLocale<'workspace'>

function readStoredTabs(): SessionId[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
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
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(tabs.slice(0, MAX_TABS)))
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

function badgeGlyphs(label: string): string {
  const cleaned = label.trim()
  if (!cleaned) return 'WS'
  const first = Array.from(cleaned)[0] ?? 'W'
  if ((first.codePointAt(0) ?? 0) > 0x7f) return first
  const words = cleaned.split(/[\s_-]+/).filter(Boolean)
  const firstWord = words[0] ?? ''
  const secondWord = words[1] ?? ''
  if (firstWord !== '' && secondWord !== '') {
    return `${Array.from(firstWord)[0] ?? ''}${Array.from(secondWord)[0] ?? ''}`.toUpperCase()
  }
  return cleaned.slice(0, 2).toUpperCase()
}

function resolveTabBadge(
  session: SessionSummary,
  workspaceNameFromMap: string | undefined,
  fallbackLabel: string,
): { glyphs: string; toneClass: string; workspaceName: string } {
  const wsName = workspaceNameFromMap
    ?? (session.presentation?.title.trim() || cwdLeaf(session.cwd) || fallbackLabel)
  const display = wsName.trim() || fallbackLabel
  let hash = 0
  for (let i = 0; i < display.length; i += 1) {
    hash = ((hash << 5) - hash + display.charCodeAt(i)) | 0
  }
  const toneClass = TONE_CLASSES[Math.abs(hash) % TONE_CLASSES.length] ?? css.tone0 ?? ''
  return { glyphs: badgeGlyphs(display), toneClass, workspaceName: display }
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

interface SessionTabItemProps {
  readonly id: SessionId
  readonly index: number
  readonly active: boolean
  readonly focusable: boolean
  readonly entering: boolean
  readonly dropBefore: boolean
  readonly workspaceName: string | undefined
  readonly useSessions: SessionTabBarProps['useSessions']
  readonly useSessionStatus: SessionTabBarProps['useSessionStatus']
  readonly bindNode: (id: SessionId, node: HTMLDivElement | null) => void
  readonly onSelect: (id: SessionId) => void
  readonly onClose: (id: SessionId) => void
  readonly onDragOverTab: (index: number) => void
  readonly onDropTab: (rawId: string, index: number) => void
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
  readonly badgeText: string
  readonly badgeClass: string
  readonly active: boolean
}

const TAB_ENTER_MS = 200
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
  entering,
  dropBefore,
  workspaceName,
  useSessions,
  useSessionStatus,
  bindNode,
  onSelect,
  onClose,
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
  const badge = resolveTabBadge(summary, workspaceName, t('defaultWorkspace.title'))

  return (
    <div
      ref={(node) => { bindNode(id, node) }}
      role="tab"
      tabIndex={focusable ? 0 : -1}
      aria-selected={active}
      data-dsh-session-tab={id}
      data-active={active ? 'true' : undefined}
      data-entering={entering ? 'true' : undefined}
      className={clsx(
        css.tab,
        active && css.tabActive,
        hasDot && css.hasDot,
        dropBefore && css.tabDropBefore,
      )}
      title={`${title} · ${badge.workspaceName}`}
      onClick={() => { onSelect(id) }}
      onDragOver={(event) => {
        if (!hasSessionDrag(event.dataTransfer.types)) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'copy'
        onDragOverTab(index)
      }}
      onDrop={(event) => {
        if (!hasSessionDrag(event.dataTransfer.types)) return
        event.preventDefault()
        event.stopPropagation()
        onDropTab(event.dataTransfer.getData(SESSION_DRAG_TYPE), index)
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
      <span className={clsx(css.badge, badge.toneClass)} aria-hidden="true">
        {badge.glyphs}
      </span>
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
          onClick={(event) => {
            event.stopPropagation()
            onClose(id)
          }}
        >
          <IconCloseOutlineRegular size={12} />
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
  const byId = useSessions(s => s.byId)
  const items = useMemo(() => (open ? tabIds.map((id) => {
    const summary = byId[id]
    const label = summary?.displayTitle.trim() || (summary?.blank ? t('session.new') : t('session.untitled'))
    return { id, label }
  }) : []), [open, tabIds, byId, t])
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
            <IconChevronDownOutlineRegular size={14} />
          </button>
        </Tooltip>
      )}
    />
  )
}

/**
 * Multi-session window tab strip rendered in the desktop 44px top bar.
 */
export function SessionTabBar({
  useSessions,
  useWorkspaces,
  useSessionStatus,
  usePanelInfo,
  useRemoteAccess,
  openSession,
  startSession,
  focusConversation,
  t,
}: SessionTabBarProps) {
  const sessionIds = useSessions(s => s.ids, sameSessionIds)
  const sessionsPhase = useSessions(s => s.phase)
  const currentId = useSessions((s) => {
    for (const id of s.ids) {
      if ((s.byId[id]?.retainedBy.mainView ?? 0) > 0) return id
    }
    return undefined
  })
  const currentIsBlank = useSessions(s =>
    currentId === undefined ? true : s.byId[currentId]?.blank === true)

  const workspaces = useWorkspaces(s => s.items)
  const archivedIds = useWorkspaces(s => s.archivedSessionIds)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const canCreateSession = useRemoteAccess('session/create')

  const sessionIdSet = useMemo(() => new Set(sessionIds), [sessionIds])
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds])

  // O(1) sessionId -> workspace display title index.
  const workspaceNameBySession = useMemo(() => {
    const map = new Map<SessionId, string>()
    for (const ws of workspaces) {
      const name = ws.title.trim() || workspaceTitleOf(ws.path)
      if (!name) continue
      for (const sid of ws.sessionIds) {
        if (!map.has(sid)) map.set(sid, name)
      }
    }
    return map
  }, [workspaces])

  const [tabIds, setTabIds] = useState<SessionId[]>(() => readStoredTabs())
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
  const [dragOverStrip, setDragOverStrip] = useState(false)
  const [dropBeforeIndex, setDropBeforeIndex] = useState<number | null>(null)
  const [enteringIds, setEnteringIds] = useState<ReadonlySet<SessionId>>(() => new Set())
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
  const mountedRef = useRef(false)
  const prevVisibleIdsRef = useRef<Set<SessionId>>(new Set())
  const prevLeftsRef = useRef<Map<SessionId, number>>(new Map())
  const enterTimersRef = useRef<Map<SessionId, number>>(new Map())
  const exitTimersRef = useRef<Map<string, number>>(new Map())
  const ghostSeqRef = useRef(0)

  const bindTabNode = useCallback((id: SessionId, node: HTMLDivElement | null) => {
    if (node === null) tabNodesRef.current.delete(id)
    else tabNodesRef.current.set(id, node)
  }, [])

  useEffect(() => () => {
    for (const timer of enterTimersRef.current.values()) window.clearTimeout(timer)
    for (const timer of exitTimersRef.current.values()) window.clearTimeout(timer)
    enterTimersRef.current.clear()
    exitTimersRef.current.clear()
  }, [])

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
    setTabIds((prev) => {
      let next = prev.filter((id) => {
        if (!sessionIdSet.has(id)) return sessionsPhase !== 'ready'
        return !archivedSet.has(id) || id === currentId
      })
      if (currentId !== undefined && closingIdRef.current !== currentId) {
        if (stayEmptyDraft) {
          if (prev.length === 0) return prev
          persistTabs([])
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
          next = next.map((id, index) => (index === targetIndex ? currentId : id))
        }
      }
      if (next.length === prev.length && next.every((id, index) => id === prev[index])) return prev
      persistTabs(next)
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

  useLayoutEffect(() => {
    const el = scrollStripRef.current
    if (el === null) {
      if (overflowingRef.current) {
        overflowingRef.current = false
        setOverflowing(false)
        setOverflowOpen(false)
      }
      return
    }
    const measureOverflow = () => {
      const next = el.scrollWidth > el.clientWidth + 2
      if (overflowingRef.current !== next) {
        overflowingRef.current = next
        setOverflowing(next)
        if (!next) setOverflowOpen(false)
      }
    }
    measureOverflow()
    window.addEventListener('resize', measureOverflow)
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measureOverflow) : null
    observer?.observe(el)
    return () => {
      window.removeEventListener('resize', measureOverflow)
      observer?.disconnect()
    }
  }, [visibleTabIds])

  useLayoutEffect(() => {
    const disabled = motionDisabled()
    const nextIds = new Set(visibleTabIds)
    if (!mountedRef.current) {
      mountedRef.current = true
      prevVisibleIdsRef.current = nextIds
      const initialLefts = new Map<SessionId, number>()
      for (const id of visibleTabIds) {
        const node = tabNodesRef.current.get(id)
        if (node !== undefined && node.offsetWidth > 0) initialLefts.set(id, node.offsetLeft)
      }
      prevLeftsRef.current = initialLefts
      return
    }

    const added: SessionId[] = []
    if (!disabled) {
      for (const id of visibleTabIds) {
        if (!prevVisibleIdsRef.current.has(id)) added.push(id)
      }
    }
    if (added.length > 0) {
      setEnteringIds((prev) => {
        const updated = new Set(prev)
        for (const id of added) updated.add(id)
        return updated
      })
      for (const id of added) {
        const prevTimer = enterTimersRef.current.get(id)
        if (prevTimer !== undefined) window.clearTimeout(prevTimer)
        enterTimersRef.current.set(id, window.setTimeout(() => {
          enterTimersRef.current.delete(id)
          setEnteringIds((prev) => {
            if (!prev.has(id)) return prev
            const updated = new Set(prev)
            updated.delete(id)
            return updated
          })
        }, TAB_ENTER_MS))
      }
    }

    const nextLefts = new Map<SessionId, number>()
    const addedSet = new Set(added)
    for (const id of visibleTabIds) {
      const node = tabNodesRef.current.get(id)
      if (node === undefined || node.offsetWidth <= 0) continue
      const nextLeft = node.offsetLeft
      nextLefts.set(id, nextLeft)
      const prevLeft = prevLeftsRef.current.get(id)
      if (!disabled && prevLeft !== undefined && !addedSet.has(id)) {
        const dx = prevLeft - nextLeft
        if (Math.abs(dx) >= 1 && Math.abs(dx) < 400 && typeof node.animate === 'function') {
          node.animate(
            [{ transform: `translateX(${dx}px)` }, { transform: 'none' }],
            { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
          )
        }
      }
    }
    prevVisibleIdsRef.current = nextIds
    prevLeftsRef.current = nextLefts
  }, [visibleTabIds])

  const handleSelect = useCallback((id: SessionId) => {
    emptyDraftRef.current = { active: false, closedId: undefined, draftId: undefined }
    pendingNewTabRef.current = { active: false, fromId: undefined }
    lastActiveTabIdRef.current = id
    setFocusedTabId(undefined)
    const node = tabNodesRef.current.get(id)
    if (node !== undefined && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: motionDisabled() ? 'auto' : 'smooth', inline: 'nearest', block: 'nearest' })
    }
    startTransition(() => {
      if (activePanelId !== null) focusConversation()
      if (id !== currentId) openSession(id)
    })
  }, [activePanelId, currentId, focusConversation, openSession])

  const handleClose = useCallback((id: SessionId) => {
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
        const badgeEl = node.querySelector<HTMLElement>(`.${css.badge}`)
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
          badgeText: badgeEl?.textContent ?? '',
          badgeClass: badgeEl?.className ?? css.badge ?? '',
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
      persistTabs(next)
      if (next.length === 0) {
        emptyDraftRef.current = { active: true, closedId: id, draftId: undefined }
        pendingNewTabRef.current = { active: false, fromId: undefined }
        lastActiveTabIdRef.current = undefined
        closingIdRef.current = id
        queueMicrotask(() => {
          if (activePanelId !== null) focusConversation()
          startSession()
        })
        return next
      }
      if (id === currentId) {
        closingIdRef.current = id
        const fallback = next[Math.max(0, idx - 1)] ?? next[0]
        if (fallback !== undefined) {
          lastActiveTabIdRef.current = fallback
          queueMicrotask(() => { openSession(fallback) })
        }
      }
      return next
    })
  }, [activePanelId, currentId, focusConversation, openSession, startSession])

  const handleNewTab = useCallback(() => {
    emptyDraftRef.current = { active: false, closedId: undefined, draftId: undefined }
    pendingNewTabRef.current = { active: true, fromId: currentId }
    if (activePanelId !== null) focusConversation()
    startSession()
  }, [activePanelId, currentId, focusConversation, startSession])

  const acceptDraggedSession = useCallback((rawId: string, insertIndex: number | null) => {
    const draggedId = rawId.trim() as SessionId
    setDragOverStrip(false)
    setDropBeforeIndex(null)
    if (!draggedId || !sessionIdSet.has(draggedId)) return
    emptyDraftRef.current = { active: false, closedId: undefined, draftId: undefined }
    pendingNewTabRef.current = { active: false, fromId: undefined }
    setTabIds((prev) => {
      const without = prev.filter(id => id !== draggedId)
      const pos = insertIndex === null ? without.length : Math.max(0, Math.min(insertIndex, without.length))
      const next = [...without.slice(0, pos), draggedId, ...without.slice(pos)].slice(0, MAX_TABS)
      persistTabs(next)
      return next
    })
    lastActiveTabIdRef.current = draggedId
    if (activePanelId !== null) focusConversation()
    if (draggedId !== currentId) openSession(draggedId)
  }, [activePanelId, currentId, focusConversation, openSession, sessionIdSet])

  const handleDragOverTab = useCallback((index: number) => {
    setDragOverStrip(true)
    setDropBeforeIndex(prev => (prev === index ? prev : index))
  }, [])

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

  return (
    <div
      className={clsx(
        css.bar,
        visibleTabIds.length === 0 && css.stripEmpty,
        dragOverStrip && css.stripDragOver,
      )}
      data-dsh-session-tabs=""
      data-empty={visibleTabIds.length === 0 ? 'true' : undefined}
      onDragOver={(event) => {
        if (!hasSessionDrag(event.dataTransfer.types)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
        if (!dragOverStrip) setDragOverStrip(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragOverStrip(false)
          setDropBeforeIndex(null)
        }
      }}
      onDrop={(event) => {
        if (!hasSessionDrag(event.dataTransfer.types)) return
        event.preventDefault()
        const id = event.dataTransfer.getData(SESSION_DRAG_TYPE)
        acceptDraggedSession(id, dropBeforeIndex)
      }}
    >
      <div
        ref={scrollStripRef}
        className={clsx(css.strip, overflowing && css.stripOverflow)}
        role="tablist"
        aria-label={t('section.sessions')}
        onKeyDown={handleTabListKeyDown}
        onBlur={handleTabListBlur}
      >
        {visibleTabIds.map((id, index) => (
          <SessionTabItem
            key={id}
            id={id}
            index={index}
            active={activePanelId === null && id === currentId}
            focusable={id === focusableTabId}
            entering={enteringIds.has(id)}
            dropBefore={dropBeforeIndex === index}
            workspaceName={workspaceNameBySession.get(id)}
            useSessions={useSessions}
            useSessionStatus={useSessionStatus}
            bindNode={bindTabNode}
            onSelect={handleSelect}
            onClose={handleClose}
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
            <span className={ghost.badgeClass}>{ghost.badgeText}</span>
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
                <IconPlusOutlineRegular size={15} />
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
