/** Window-chrome controls for the desktop top tabbar and hidden macOS sidebar (frame shell.leading seat). */
import { useEffect, useRef, useSyncExternalStore } from 'react'
import clsx from 'clsx'
import {
  focusWithoutRing, IconNewChatOutlineRegular, IconPanelLeftOutlineRegular, IconSearchOutlineRegular, isBehindModal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the frame's shell.leading slot declaration and ShellMode types.
import type { ShellModeSnapshot, UseShellMode } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarRootInjected } from './contract/slots.ts'
import type { SidebarChromeState } from './stores.ts'
import css from './HeaderLeadingControls.module.css'

/** Full props of the shell.leading occupant. */
export type HeaderLeadingControlsProps =
  PropsRuntime<'shell.leading'>
  & Omit<InjectFace<SidebarRootInjected>, 'useShellMode'>
  & { useShellMode?: UseShellMode | undefined }
  & PropsLocale<'sidebar'>

const noopSubscribe = (): (() => void) => () => {}
const FALLBACK_SHELL_MODE: ShellModeSnapshot = { mode: 'classic', capable: false, desktopTabs: false }
const useShellModeFallback: UseShellMode = selector => selector(FALLBACK_SHELL_MODE)
const FALLBACK_CHROME: SidebarChromeState = { searchOpen: false, collapsed: false }

function readDocumentFullscreen(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute('data-fullscreen')
}

function subscribeDocumentFullscreen(onStoreChange: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  const observer = new MutationObserver(() => { onStoreChange() })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-fullscreen'] })
  return () => { observer.disconnect() }
}

/**
 * Sidebar-open, unified search, and New Session controls in the frame's window-chrome seat.
 * In desktop top-tabs mode (`useShellMode(s => s.desktopTabs)`), this seat permanently hosts
 * the search + sidebar toggle pair inside the 44px top bar.
 */
export function HeaderLeadingControls({
  toggleSidebar, startSession, requestSearch, sidebarChrome, trackEntryClick,
  useRemoteAccess, useShortcuts, useShellMode, t,
}: HeaderLeadingControlsProps) {
  const desktopTabs = (useShellMode ?? useShellModeFallback)(s => s.desktopTabs)
  const canStartSession = useRemoteAccess('session/create')
  const desktop = document.documentElement.hasAttribute('data-platform')
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  const searchShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.search'))
  const searchBtnRef = useRef<HTMLButtonElement>(null)
  const toggleBtnRef = useRef<HTMLButtonElement>(null)
  const chrome = useSyncExternalStore(
    sidebarChrome?.state.subscribe ?? noopSubscribe,
    () => sidebarChrome?.state.getSnapshot() ?? FALLBACK_CHROME,
    () => FALLBACK_CHROME,
  )
  const fullscreen = useSyncExternalStore(
    subscribeDocumentFullscreen,
    readDocumentFullscreen,
    () => false,
  )

  useEffect(() => {
    if (sidebarChrome === undefined || !desktopTabs) return
    sidebarChrome.bindFocusHandlers({
      toggle: () => {
        const button = toggleBtnRef.current
        if (button !== null && !isBehindModal(button)) focusWithoutRing(button, { preventScroll: true })
      },
      search: () => {
        const button = searchBtnRef.current
        if (button !== null && !isBehindModal(button)) button.focus({ preventScroll: true })
      },
    })
    return () => { sidebarChrome.bindFocusHandlers(null) }
  }, [sidebarChrome, desktopTabs])

  if (desktopTabs) {
    const toggleLabel = chrome.collapsed ? t('toggle.open') : t('toggle.collapse')
    const collapsedRailSeat = chrome.collapsed && (document.documentElement.dataset.platform !== 'darwin' || fullscreen)
    const searchBtn = (
      <Tooltip label={t('search.aria')} shortcutKeys={searchShortcut?.keys} side="bottom" delayMs={500} portal>
        <button
          ref={searchBtnRef}
          type="button"
          className={clsx(css.iconButton, chrome.searchOpen && css.active)}
          data-dsh-sidebar-search="true"
          aria-label={t('search.aria')}
          aria-keyshortcuts={searchShortcut?.aria}
          aria-expanded={chrome.searchOpen}
          onClick={() => {
            if (!sidebarChrome?.toggleSearch()) requestSearch?.()
          }}
        >
          <IconSearchOutlineRegular size={15} />
        </button>
      </Tooltip>
    )
    const toggleBtn = (
      <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} side="bottom" delayMs={500} portal>
        <button
          ref={toggleBtnRef}
          data-sidebar-opener
          data-sidebar-toggle
          data-dsh-sidebar-toggle
          type="button"
          className={css.iconButton}
          aria-label={toggleLabel}
          aria-keyshortcuts={shortcut?.aria}
          onClick={() => { toggleSidebar() }}
        >
          <IconPanelLeftOutlineRegular size={15} />
        </button>
      </Tooltip>
    )
    return (
      <div className={clsx(css.controls, css.desktopPair, collapsedRailSeat && css.collapsedRailPair)} data-dsh-desktop-leading="">
        {collapsedRailSeat ? (
          <>
            <span className={css.railToggleSeat}>{toggleBtn}</span>
            {searchBtn}
          </>
        ) : (
          <>
            {searchBtn}
            {toggleBtn}
          </>
        )}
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
