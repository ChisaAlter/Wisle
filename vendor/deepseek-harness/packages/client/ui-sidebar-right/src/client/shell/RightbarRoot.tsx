/** Root-scoped controller for the right Sidebar's Session content. */
import { memo, useLayoutEffect } from 'react'
import type { HostObservable, InjectFace, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SidebarSessionViewSnapshot } from '../session-views.ts'
import type {} from '../contract/slots.ts'
import { isRightbarDisabledPresentation } from '../stores.ts'
import type { SidebarRightPresentation } from './SidebarRight.tsx'
import css from './SidebarRight.module.css'

/** Root-only retained Session targets and their committed mount lifetimes. */
export interface RightbarRootInjected {
  readonly hooks: { readonly views: HostObservable<readonly SidebarSessionViewSnapshot[]> }
  readonly mountView: (reference: SessionReference) => () => void
  readonly syncPresentation?: (presentation: SidebarRightPresentation) => void
}

type RootProps = PropsRuntime<'rightbar'> & PropsRenderSlots<'rightbar.session'> & InjectFace<RightbarRootInjected>

const SessionView = memo(function SessionView({
  view, visible, useSessions, SessionProvider, renderSlot, mountView, width, viewportWidth, canShow,
}: Pick<RootProps, 'useSessions' | 'SessionProvider' | 'renderSlot' | 'mountView' | 'width' | 'viewportWidth' | 'canShow'>
  & { readonly view: SidebarSessionViewSnapshot; readonly visible: boolean }) {
  useLayoutEffect(() => mountView(view.reference), [mountView, view.reference])
  const disabled = useSessions(state => isRightbarDisabledPresentation(state.byId[view.sessionId]?.presentation))
  if (disabled) return null
  const active = visible && view.selected
  return <div className={css.session} hidden={!active} data-sidebar-right-session={view.sessionId}>
    <SessionProvider session={view.reference}>
      {renderSlot('rightbar.session', { width, viewportWidth, canShow, active, retainTab: view.retainTab })}
    </SessionProvider>
  </div>
})

/**
 * Keep independent Session subtrees and hide those outside the selected Conversation.
 * @param props - frame geometry, view targets and the authorized Session renderer.
 * @returns the foreground and retained background Sidebars.
 */
export function RightbarRoot({ usePanelInfo, useViews, useSessions, syncPresentation, ...props }: RootProps) {
  const visible = usePanelInfo(info => info.activePanelId === null)
  const views = useViews(value => value)
  const selectedId = views.find(view => view.selected)?.sessionId
  const selectedDisabled = useSessions(state =>
    selectedId !== undefined && isRightbarDisabledPresentation(state.byId[selectedId]?.presentation))
  useLayoutEffect(() => {
    if (visible && selectedDisabled) syncPresentation?.({ shown: false, track: false, fullscreen: false })
  }, [visible, selectedDisabled, syncPresentation])
  return <>{views.map(view => <SessionView key={view.sessionId} {...props} useSessions={useSessions} view={view} visible={visible} />)}</>
}
