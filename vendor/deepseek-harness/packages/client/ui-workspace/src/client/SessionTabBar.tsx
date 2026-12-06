/**
 * Multi-session top tab bar hosted in the desktop 40px global titlebar
 * (`shell.titlebar.tabs`). Tracks open sessions across switches, shows
 * workspace monogram badges and status dots, and lets the user switch,
 * create (+), or close tabs without leaving the top window chrome.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { IconCloseOutlineRegular, IconPlusOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import css from './SessionTabBar.module.css'

const STORAGE_KEY = 'dsh.desktop.sessionTabs.v1'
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
  workspaces: readonly WorkspaceView[],
  fallbackLabel: string,
): { glyphs: string; toneClass: string; workspaceName: string } {
  const ownerWs = workspaces.find(ws => ws.sessionIds.includes(session.id))
  const wsName = ownerWs !== undefined
    ? (ownerWs.title?.trim() || workspaceTitleOf(ownerWs.path))
    : (session.presentation?.title?.trim() || cwdLeaf(session.cwd) || fallbackLabel)
  const display = wsName.trim() || fallbackLabel
  let hash = 0
  for (let i = 0; i < display.length; i += 1) {
    hash = ((hash << 5) - hash + display.charCodeAt(i)) | 0
  }
  const toneClass = TONE_CLASSES[Math.abs(hash) % TONE_CLASSES.length] ?? css.tone0 ?? ''
  return { glyphs: badgeGlyphs(display), toneClass, workspaceName: display }
}

/**
 * Multi-session window tab strip rendered in the desktop 40px top bar.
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
  const sessions = useSessions(s => s)
  const workspaces = useWorkspaces(s => s.items)
  const archivedIds = useWorkspaces(s => s.archivedSessionIds)
  const statuses = useSessionStatus(s => s)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const canCreateSession = useRemoteAccess('session/create')

  const currentId = useMemo(
    () => Object.values(sessions.byId).find(s => (s.retainedBy.mainView ?? 0) > 0)?.id,
    [sessions.byId],
  )
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds])

  const [tabIds, setTabIds] = useState<SessionId[]>(() => readStoredTabs())
  const closingIdRef = useRef<SessionId | null>(null)

  useEffect(() => {
    if (closingIdRef.current !== null && currentId !== closingIdRef.current) {
      closingIdRef.current = null
    }
    setTabIds((prev) => {
      let next = prev.filter((id) => {
        const summary = sessions.byId[id]
        if (summary === undefined) return sessions.phase !== 'ready'
        return !archivedSet.has(id) || id === currentId
      })
      if (currentId !== undefined && closingIdRef.current !== currentId && !next.includes(currentId)) {
        next = [...next, currentId].slice(-MAX_TABS)
      }
      if (next.length === prev.length && next.every((id, index) => id === prev[index])) return prev
      persistTabs(next)
      return next
    })
  }, [sessions.byId, sessions.phase, archivedSet, currentId])

  const visibleTabs = useMemo(
    () => tabIds
      .map(id => sessions.byId[id])
      .filter((summary): summary is SessionSummary => summary !== undefined),
    [tabIds, sessions.byId],
  )

  const handleSelect = useCallback((id: SessionId) => {
    if (activePanelId !== null) focusConversation()
    if (id !== currentId) openSession(id)
  }, [activePanelId, currentId, focusConversation, openSession])

  const handleClose = useCallback((id: SessionId) => {
    setTabIds((prev) => {
      if (prev.length <= 1) return prev
      const idx = prev.indexOf(id)
      const next = prev.filter(item => item !== id)
      persistTabs(next)
      if (id === currentId) {
        closingIdRef.current = id
        const fallback = next[Math.max(0, idx - 1)] ?? next[0]
        if (fallback !== undefined) {
          queueMicrotask(() => { openSession(fallback) })
        }
      }
      return next
    })
  }, [currentId, openSession])

  const handleNewTab = useCallback(() => {
    if (activePanelId !== null) focusConversation()
    startSession()
  }, [activePanelId, focusConversation, startSession])

  return (
    <div className={css.strip} role="tablist" aria-label={t('section.sessions')} data-dsh-session-tabs="">
      {visibleTabs.map((summary) => {
        const active = activePanelId === null && summary.id === currentId
        const status = statuses.get(summary.id)
        const running = status?.running ?? summary.running
        const unread = status?.completionUnread === true
        const failed = status?.completionFailed === true
        const hasDot = running || unread || failed
        const title = summary.displayTitle.trim() || (summary.blank ? t('session.new') : t('session.untitled'))
        const badge = resolveTabBadge(summary, workspaces, t('defaultWorkspace.title'))
        const closable = visibleTabs.length > 1
        return (
          <div
            key={summary.id}
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            data-dsh-session-tab={summary.id}
            data-active={active ? 'true' : undefined}
            className={clsx(css.tab, active && css.tabActive, hasDot && css.hasDot)}
            title={`${title} · ${badge.workspaceName}`}
            onClick={() => { handleSelect(summary.id) }}
            onAuxClick={(event) => {
              if (event.button === 1 && closable) {
                event.preventDefault()
                handleClose(summary.id)
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                handleSelect(summary.id)
              }
            }}
          >
            <span className={clsx(css.badge, badge.toneClass)} aria-hidden="true">
              {badge.glyphs}
            </span>
            <span className={css.title}>{title}</span>
            <span className={css.trailing}>
              {hasDot && <span className={clsx(css.dot, failed && css.dotWarn)} aria-hidden="true" />}
              {closable && (
                <button
                  type="button"
                  className={css.closeBtn}
                  data-dsh-session-tab-close={summary.id}
                  aria-label={t('tabs.close')}
                  title={t('tabs.close')}
                  onClick={(event) => {
                    event.stopPropagation()
                    handleClose(summary.id)
                  }}
                >
                  <IconCloseOutlineRegular size={10} />
                </button>
              )}
            </span>
          </div>
        )
      })}
      {canCreateSession && (
        <Tooltip label={t('session.new.label')} side="bottom" delayMs={500} portal>
          <button
            type="button"
            className={css.newBtn}
            data-dsh-session-tab-new=""
            aria-label={t('session.new.label')}
            onClick={handleNewTab}
          >
            <IconPlusOutlineRegular size={14} />
          </button>
        </Tooltip>
      )}
    </div>
  )
}
