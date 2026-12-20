/** Titlebar trailing entry that shows or hides the active Session's panel. */
import { useCallback, useEffect, useId, useRef, type CSSProperties, type ReactNode } from 'react'
import { Button, IconFlatListOutlineMedium, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
// Type-only: the `useMediaQuery` standard prop merge.
import type {} from '@deepseek-ai/dsh-client-ui-responsive/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { panelElementId, toggleElementId } from './element-ids.ts'
import { createBorderGlowController, type BorderGlowController } from './glow.ts'
import type { SessionIslandPart, SessionPanelToggleProps } from './slots.ts'
import { presentationOf } from './visibility.ts'
import css from './SessionPanelToggle.module.css'

/** No source reports, so a Session without reports keeps one array identity. */
const NO_ISLAND: readonly SessionIslandPart[] = []

/**
 * A stretch of the toggle that takes no width while it is not shown. It stays
 * mounted either way, so the stylesheet moves it between the two widths and
 * the toggle and its other contents follow. The toggle's accessible name
 * carries what a stretch shows.
 * @param props - whether the stretch shows, the class that styles it, and its content.
 * @returns the stretch.
 */
function Collapse({ shown, className, children }: { shown: boolean; className: string | undefined; children: ReactNode }): ReactNode {
  return (
    <span className={`${css.collapse} ${className}`} data-collapsed={shown ? undefined : ''} aria-hidden="true">
      <span>{children}</span>
    </span>
  )
}

/**
 * Render the toggle for the active main-view Session. While work runs, a glow
 * circles its border. While the panel is available and hidden, the Session
 * island replaces the glyph with one part per activity source that has ongoing
 * work, in the reader's section order. Blank home sessions, managed sessions,
 * and non-conversation main panels render nothing.
 * @param props - titlebar state, active Session selection, docking room, visibility, island, hold, toggle action, and copy.
 * @returns the titlebar toggle, or null when no active conversation is shown.
 */
export function SessionPanelToggle(props: SessionPanelToggleProps): ReactNode {
  const { managedSession, usePanelInfo, useSessions } = props
  const onConversation = usePanelInfo(info => info.activePanelId === null)
  const sessionId = useSessions((s) => {
    const mainView = Object.values(s.byId).find(session => (session.retainedBy.mainView ?? 0) > 0)
    if (mainView === undefined) return undefined
    if ((mainView.presentation as { readonly rightbar?: string } | undefined)?.rightbar === 'none') return undefined
    const presentationOwned = mainView.presentation !== undefined
    if (!presentationOwned && mainView.blank && !mainView.running) return undefined
    return mainView.id
  })

  if (!onConversation || managedSession || sessionId === undefined) return null

  return <ActiveSessionPanelToggle {...props} sessionId={sessionId} />
}

function ActiveSessionPanelToggle({
  sessionId, renderSlot, SessionProvider, useDockable, useVisibility, useIsland, watchIsland, toggle, useMediaQuery, t,
}: SessionPanelToggleProps & { sessionId: SessionId }): ReactNode {
  const dockable = useDockable(entries => entries.get(sessionId))
  const shown = useVisibility(visibility => presentationOf(dockable === true, visibility, sessionId) !== 'hidden')
  const island = useIsland(entries => entries.get(sessionId)) ?? NO_ISLAND
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)')
  const available = dockable !== undefined
  const open = available && shown
  const running = island.filter(part => part.count !== 0)
  const hasRunning = running.length > 0
  const summarized = available && hasRunning && !open
  const label = available ? t(open ? 'toggle.hide' : 'toggle.show') : t('toggle.unavailable')
  const nameId = useId()
  const islandId = useId()
  const glowRef = useRef<HTMLSpanElement>(null)
  const trackRef = useRef<HTMLSpanElement>(null)
  const glowController = useRef<BorderGlowController | null>(null)
  const onToggle = useCallback((): void => { toggle(sessionId) }, [sessionId, toggle])
  // The activity sources report while the toggle is mounted, so a closed panel still counts what runs.
  useEffect(() => watchIsland(sessionId), [sessionId, watchIsland])
  // Create the border-glow controller once per mounted toggle and dispose it on unmount.
  useEffect(() => {
    const glow = glowRef.current
    const track = trackRef.current
    /* v8 ignore next -- both spans mount unconditionally inside the toggle button. */
    if (glow === null || track === null) return
    const controller = createBorderGlowController(glow, track, {
      head: css.beadHead,
      tail: css.beadTail,
    })
    glowController.current = controller
    return () => {
      controller.dispose()
      glowController.current = null
    }
  }, [])
  useEffect(() => {
    glowController.current?.setActive(hasRunning && !reducedMotion, reducedMotion)
  }, [hasRunning, reducedMotion])
  // The name and the running work join with a space, as the referenced elements of a label do.
  const labelledBy = summarized ? `${nameId} ${islandId}` : nameId
  return (
    <Tooltip label={label} side="bottom" delayMs={500} portal>
      <Button
        size="sm"
        id={toggleElementId(sessionId)}
        className={css.trigger}
        aria-expanded={open}
        aria-controls={open ? panelElementId(sessionId) : undefined}
        aria-disabled={available ? undefined : true}
        aria-labelledby={labelledBy}
        data-session-panel-toggle=""
        data-running={hasRunning ? '' : undefined}
        onClick={onToggle}
      >
        <Collapse shown={!summarized} className={css.glyph}><IconFlatListOutlineMedium size={16} /></Collapse>
        {island.map(({ id, title, count }) => {
          const shownCount = count !== undefined && count > 0 ? count : undefined
          return (
            <Collapse key={id} shown={summarized && count !== 0} className={css.part}>
              <span className={css.icon}>
                <SessionProvider>
                  {renderSlot('conversation.session.panel.activity.icon', {}, { entryKey: id })}
                </SessionProvider>
              </span>
              {/* Only another source's work collapses the title, so a part that opens or leaves alone moves in one piece. */}
              <Collapse shown={running.every(part => part.id === id)} className={css.title}>{title}</Collapse>
              {/* Empty for an uncounted or idle source, so no zero appears while a part leaves. */}
              <span className={css.count} style={{ '--digits': shownCount === undefined ? 0 : String(shownCount).length } as CSSProperties}>
                {/* Keyed by its value, so a changed count replays the emphasis. */}
                {shownCount !== undefined && <span key={shownCount}>{shownCount}</span>}
              </span>
            </Collapse>
          )
        })}
        <span id={nameId} className={css.name}>{t('panel.name')}</span>
        {summarized && (
          <span id={islandId} className={css.name}>
            {running.map(({ title, count }) => count === undefined ? title : t('island.part', { title, count })).join(t('island.separator'))}
          </span>
        )}
        <span ref={glowRef} className={css.glow} aria-hidden="true">
          <span ref={trackRef} className={css.track} />
        </span>
      </Button>
    </Tooltip>
  )
}
