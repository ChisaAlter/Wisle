/** Window-chrome controls for the desktop top tabbar and hidden macOS sidebar (frame shell.leading seat). */
import { useEffect, useLayoutEffect, useState } from 'react'
import clsx from 'clsx'
import {
  IconNewChatOutlineRegular, IconPanelLeftOutlineRegular, IconSearchOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the frame's shell.leading slot declaration.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarRootInjected } from './contract/slots.ts'
import css from './HeaderLeadingControls.module.css'

/** Full props of the shell.leading occupant. */
export type HeaderLeadingControlsProps =
  PropsRuntime<'shell.leading'>
  & InjectFace<SidebarRootInjected>
  & PropsLocale<'sidebar'>

/**
 * Sidebar-open, unified search, and New Session controls in the frame's window-chrome seat.
 * In desktop top-tabs mode (`data-desktop-tabs="true"`), this seat permanently hosts the
 * `🔍` + `◧` pair inside the 40px top bar (aligned to R:8px when expanded, L:12px when collapsed to 0px).
 */
export function HeaderLeadingControls({
  toggleSidebar, startSession, requestSearch, trackEntryClick, useRemoteAccess, useShortcuts, t,
}: HeaderLeadingControlsProps) {
  const readDesktopTabs = (): boolean => {
    if (document.documentElement.dataset.desktopTabs !== 'true' || document.documentElement.hasAttribute('data-windows-titlebar')) {
      return false
    }
    const frameEl = document.querySelector('[data-dsh-frame]')
    return frameEl ? frameEl.hasAttribute('data-desktop-tabs') : true
  }
  const [desktopTabs, setDesktopTabs] = useState(readDesktopTabs)
  useLayoutEffect(() => {
    setDesktopTabs(readDesktopTabs())
    const onDesktopTabsState = (event: Event): void => {
      const active = Boolean((event as CustomEvent<{ active?: boolean }>).detail?.active)
      setDesktopTabs(active && !document.documentElement.hasAttribute('data-windows-titlebar'))
    }
    window.addEventListener('dsh-desktop-tabs-state', onDesktopTabsState)
    return () => { window.removeEventListener('dsh-desktop-tabs-state', onDesktopTabsState) }
  }, [])
  const canStartSession = useRemoteAccess('session/create')
  const desktop = document.documentElement.hasAttribute('data-platform')
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  const searchShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.search'))
  const [searchOpen, setSearchOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => document.querySelector('[data-dsh-frame]')?.hasAttribute('data-sidebar-collapsed') ?? false,
  )

  useEffect(() => {
    if (!desktopTabs) return
    const onState = (event: Event): void => {
      const detail = (event as CustomEvent<{ open?: boolean }>).detail
      setSearchOpen(Boolean(detail?.open))
    }
    const onCollapsed = (event: Event): void => {
      const detail = (event as CustomEvent<{ collapsed?: boolean }>).detail
      setSidebarCollapsed(Boolean(detail?.collapsed))
    }
    window.addEventListener('dsh-sidebar-search-state', onState)
    window.addEventListener('dsh-sidebar-collapsed-state', onCollapsed)
    return () => {
      window.removeEventListener('dsh-sidebar-search-state', onState)
      window.removeEventListener('dsh-sidebar-collapsed-state', onCollapsed)
    }
  }, [desktopTabs])

  if (desktopTabs) {
    const toggleLabel = sidebarCollapsed ? t('toggle.open') : t('toggle.collapse')
    return (
      <div className={clsx(css.controls, css.desktopPair)} data-dsh-desktop-leading="">
        <Tooltip label={t('search.aria')} shortcutKeys={searchShortcut?.keys} side="bottom" delayMs={500} portal>
          <button
            type="button"
            className={clsx(css.iconButton, searchOpen && css.active)}
            data-dsh-sidebar-search="true"
            aria-label={t('search.aria')}
            aria-keyshortcuts={searchShortcut?.aria}
            aria-expanded={searchOpen}
            onClick={() => {
              const ev = new CustomEvent('dsh-sidebar-search-toggle', { cancelable: true })
              window.dispatchEvent(ev)
              if (!ev.defaultPrevented) requestSearch?.()
            }}
          >
            <IconSearchOutlineRegular size={16} />
          </button>
        </Tooltip>
        <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} side="bottom" delayMs={500} portal>
          <button
            data-sidebar-opener
            data-sidebar-toggle
            data-dsh-sidebar-toggle
            type="button"
            className={css.iconButton}
            aria-label={toggleLabel}
            aria-keyshortcuts={shortcut?.aria}
            onClick={() => { toggleSidebar() }}
          >
            <IconPanelLeftOutlineRegular size={16} />
          </button>
        </Tooltip>
      </div>
    )
  }

  return (
    <div className={css.controls}>
      <Tooltip label={t('toggle.open')} shortcutKeys={shortcut?.keys} delayMs={500}>
        <button
          data-sidebar-opener
          type="button"
          className={css.iconButton}
          aria-label={t('toggle.open')}
          aria-keyshortcuts={shortcut?.aria}
          onClick={() => { toggleSidebar() }}
        >
          <IconPanelLeftOutlineRegular size={16} />
        </button>
      </Tooltip>
      {desktop && canStartSession && (
        <Tooltip label={t('session.new.label')} shortcutKeys={newShortcut?.keys} delayMs={500}>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('session.new.label')}
            aria-keyshortcuts={newShortcut?.aria}
            onClick={() => {
              trackEntryClick({ menu_name: 'new_session', position: 'titlebar' })
              startSession()
            }}
          >
            <IconNewChatOutlineRegular size={16} />
          </button>
        </Tooltip>
      )}
    </div>
  )
}
