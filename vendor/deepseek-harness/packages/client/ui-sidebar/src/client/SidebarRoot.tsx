/**
 * Sidebar shell: column geometry, plugin region tabs, and global panel navigation.
 * Collapse is a slide plus crossfade:
 * content freezes at its expanded width (inline style) and fades out in place
 * while the sliding column (AppFrame grid tracks) clips it — nothing reflows
 * mid-slide. At settle the wide-only content unmounts and the upper
 * controls enter the 56px rail from the same horizontal offset (one icon each,
 * same top-down order) on one fade that ends with the slide. The bottom-pinned
 * settings control only fades. The workspace/session browsing region between
 * global panel rows and the foot is the `sidebar.workspaces` registrant's,
 * and the foot holds `sidebar.settings` plus `sidebar.footer.action`; the shell
 * hands them the wide flag (plus an expand request callback for the browser).
 * Through the browser's hookContext, the shell also hands it the scroller hook
 * that continues wheel scrolling over the sidebar viewport into its list.
 *
 * The column also owns whether the scroll regions nested in it draw a
 * scrollbar at all: the shell tracks the pointer and rebinds ui-theme's
 * scrollbar indirection away while it is elsewhere, so a list the user is not
 * pointing at carries no bar.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import clsx from 'clsx'
import {
  FishLogo, IconAgentPresetOutlineRegular, IconAppsAddOutlineRegular, IconBranchOutlineRegular,
  IconCloseFillRegular, IconEllipsisOutlineRegular, IconLayoutClassicOutline16, IconLayoutTabsOutline16, IconNewChatOutlineMedium, IconNewChatOutlineRegular,
  IconPanelLeftOutlineRegular, IconPinFillRegular, IconSearchOutlineRegular,
  focusWithoutRing, isBehindModal, isDarwinDesktop, Menu, ShortcutKeys, Toast,
  Tooltip, useModalLayer, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MainPanelId, ShellModeSnapshot, UseShellMode } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { InjectFace, PropsRenderFactories, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  SidebarPanelActionsOwnerProps, SidebarPanelMetadata, SidebarRootComponentProps, SidebarRootInjected, SidebarSectionHookContext,
  SidebarSectionOwnerProps,
} from './contract/slots.ts'
import { SESSIONS_TAB_ID } from './stores.ts'
import { FIXED_PANEL_ID } from './panel-pins.ts'
import { createScrollHandoff } from './scroll-handoff.ts'
import css from './SidebarRoot.module.css'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

/** Format complete-build metadata for the local brand badge. */
function localBuildVersion(): string | undefined {
  const version = process.env.DSH_CLIENT_VERSION
  if (version === undefined) return undefined
  const commit = process.env.DSH_CLIENT_COMMIT_HASH
  return version
    + (commit === undefined ? '' : `-${commit}`)
    + (process.env.DSH_CLIENT_GIT_DIRTY === 'true' ? '-dirty' : '')
}

type PanelRowProps =
  Pick<SidebarPanelMetadata, 'id' | 'label'>
  & Pick<SidebarSectionOwnerProps, 'wide'>
  & Pick<PropsRuntime<'sidebar'>, 'usePanelInfo'>
  & Pick<InjectFace<SidebarRootInjected>, 'selectPanel' | 'trackEntryClick' | 'setPinned'>
  & { readonly unpinLabel: string; readonly unpinTooltip: string; readonly canUnpin: boolean }
  & PropsRenderFactories

/** Analytics category of an official panel; other panels are never reported. */
function officialEntry(id: string): 'plugin' | 'cron' | undefined {
  if (id === 'plugins') return 'plugin'
  return id === 'schedules' ? 'cron' : undefined
}

const noopSubscribe = (): (() => void) => () => {}

const FALLBACK_SHELL_MODE: ShellModeSnapshot = { mode: 'classic', capable: false, desktopTabs: false }
const useShellModeFallback: UseShellMode = selector => selector(FALLBACK_SHELL_MODE)

/** Each panel row subscribes only to its own selection state. */
function PanelRow({
  id, label, wide, unpinLabel, unpinTooltip, canUnpin, usePanelInfo, selectPanel, setPinned, trackEntryClick, renderFactorySlot,
}: PanelRowProps) {
  const active = usePanelInfo(info => info.activePanelId === id)
  const trailing = useId()
  return (
    <div className={clsx(css.panelEntry, wide && css.panelEntryWide, active && css.panelEntryActive)}>
      <Tooltip label={label} delayMs={500} disabled={wide}>
        <button
          type="button"
          className={css.panelRow}
          aria-label={label}
          data-dsh-panel={id} data-dsh-sidebar-row
          aria-describedby={trailing}
          aria-current={active ? 'page' : undefined}
          onClick={() => {
            const entry = officialEntry(id)
            if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar' })
            selectPanel(id)
          }}
        >
          <span className={css.panelGlyph} aria-hidden="true">
            {renderFactorySlot('sidebar.panel.icon', { id, size: wide ? 16 : 18, active })}
          </span>
          {wide && (
            <span className={clsx(css.panelTitle, css.wide)}>
              {label}
            </span>
          )}
          <span id={trailing} className={css.panelTrailing}>{renderFactorySlot('sidebar.panel.trailing', { id, wide, active })}</span>
        </button>
      </Tooltip>
      {wide && canUnpin && <Tooltip label={unpinTooltip} side="bottom" align="end" delayMs={500} portal>
        <button type="button" className={css.panelUnpin} aria-label={unpinLabel} onClick={(event) => {
          // Unpin is rendered only while this navigation also renders More.
          const navigation = event.currentTarget.closest('nav') as HTMLElement
          const more = navigation.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement
          focusWithoutRing(more)
          setPinned(id, false)
        }}>
          <IconPinFillRegular size={14} />
        </button>
      </Tooltip>}
    </div>
  )
}

function DockPanelButton({
  id, label, usePanelInfo, selectPanel, trackEntryClick, renderFactorySlot,
}: Pick<PanelRowProps, 'id' | 'label' | 'usePanelInfo' | 'selectPanel' | 'trackEntryClick' | 'renderFactorySlot'>) {
  const active = usePanelInfo(info => info.activePanelId === id)
  const trailing = useId()
  return (
    <Tooltip label={label} side="top" delayMs={500} portal>
      <button
        type="button"
        className={clsx(css.dockBtn, active && css.dockBtnActive)}
        aria-label={label}
        data-dsh-panel={id}
        data-dsh-sidebar-row
        aria-describedby={trailing}
        aria-current={active ? 'page' : undefined}
        onClick={() => {
          const entry = officialEntry(id)
          if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar' })
          selectPanel(id as MainPanelId)
        }}
      >
        <span className={css.dockGlyph} aria-hidden="true">
          {renderFactorySlot('sidebar.panel.icon', { id, size: 16, active })}
        </span>
        <span id={trailing} className={css.dockBadge}>
          {renderFactorySlot('sidebar.panel.trailing', { id, wide: true, active })}
        </span>
      </button>
    </Tooltip>
  )
}

function HomeIcon({ active }: { active: boolean }) {
  if (active) {
    return (
      <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M9.33 2.57a1.1 1.1 0 0 1 1.34 0l6.25 4.86c.37.29.58.73.58 1.2v7.62c0 .97-.78 1.75-1.75 1.75h-3.5a.75.75 0 0 1-.75-.75V13a1.5 1.5 0 0 0-3 0v4.25a.75.75 0 0 1-.75.75h-3.5A1.75 1.75 0 0 1 2.5 16.25V8.63c0-.47.21-.91.58-1.2l6.25-4.86Z"
          fill="currentColor"
        />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
      <path
        d="M3.25 8.65 10 3.4l6.75 5.25v7.6c0 .55-.45 1-1 1h-3.5V13a2.25 2.25 0 0 0-4.5 0v4.25h-3.5c-.55 0-1-.45-1-1v-7.6Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function RailPanelButton({
  id, label, usePanelInfo, selectPanel, trackEntryClick, renderFactorySlot,
}: Pick<PanelRowProps, 'id' | 'label' | 'usePanelInfo' | 'selectPanel' | 'trackEntryClick' | 'renderFactorySlot'>) {
  const active = usePanelInfo(info => info.activePanelId === id)
  const trailing = useId()
  return (
    <Tooltip label={label} side="right" delayMs={500} portal>
      <button
        type="button"
        className={clsx(css.railBtn, active && css.railBtnActive)}
        aria-label={label}
        data-dsh-panel={id}
        data-dsh-sidebar-row
        aria-describedby={trailing}
        aria-current={active ? 'page' : undefined}
        onClick={() => {
          const entry = officialEntry(id)
          if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar' })
          selectPanel(id as MainPanelId)
        }}
      >
        <span className={css.railGlyph} aria-hidden="true">
          {renderFactorySlot('sidebar.panel.icon', { id, size: 18, active })}
        </span>
        <span id={trailing} className={css.railBadge}>
          {renderFactorySlot('sidebar.panel.trailing', { id, wide: false, active })}
        </span>
      </button>
    </Tooltip>
  )
}

type PanelMoreMenuProps =
  Pick<SidebarSectionOwnerProps, 'wide'>
  & Omit<SidebarPanelActionsOwnerProps, 'onDismiss'>
  & PropsRenderSlots<'sidebar.panellist.actions'>
  & Pick<InjectFace<SidebarRootInjected>, 'trackEntryClick'>
  & { readonly label: string; readonly compact?: boolean; readonly rail?: boolean }

/** The panel list's More launcher: a panel-row, dock, or persistent-rail button whose menu rows come from `sidebar.panellist.actions`. */
function PanelMoreMenu({ wide, label, compact = false, rail = false, entries, onOpen, onPinnedChange, trackEntryClick, renderSlot }: PanelMoreMenuProps) {
  const [open, setOpen] = useState(false)
  const onDismiss = (): void => { setOpen(false) }
  const menuSideProps = rail
    ? { side: 'right' as const, align: 'start' as const }
    : compact
      ? { side: 'top' as const, align: 'end' as const }
      : {}
  const tooltipSideProps = rail
    ? { side: 'right' as const }
    : compact
      ? { side: 'top' as const }
      : {}
  return (
    <Menu
      open={open}
      onClose={onDismiss}
      {...menuSideProps}
      portal
      autoFocus
      className={css.moreAnchor}
      listClassName={css.moreMenu}
      anchor={(
        <Tooltip label={label} {...tooltipSideProps} delayMs={500} disabled={wide && !compact && !rail} portal={compact || rail}>
          <button
            type="button"
            className={rail ? css.railBtn : compact ? css.dockBtn : css.panelRow}
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => {
              trackEntryClick({ menu_name: 'more', position: 'sidebar' })
              setOpen(value => !value)
            }}
          >
            <span className={rail ? css.railGlyph : compact ? css.dockGlyph : css.panelGlyph} aria-hidden="true">
              {rail
                ? <IconEllipsisOutlineRegular size={18} />
                : <IconAppsAddOutlineRegular size={compact ? 16 : wide ? 16 : 18} />}
            </span>
            {wide && !compact && !rail && <span className={clsx(css.panelTitle, css.wide)}>{label}</span>}
          </button>
        </Tooltip>
      )}>
      {renderSlot('sidebar.panellist.actions', { entries, onOpen, onPinnedChange, onDismiss })}
    </Menu>
  )
}

/**
 * Render the sidebar column shell.
 * @param props - composed slot props (runtime share + injected callbacks, contract/slots.ts).
 * @returns the sidebar element tree.
 */
export function SidebarRoot({
  collapsed,
  width,
  drawer = false,
  startSession,
  toggleSidebar,
  selectPanel,
  selectHome,
  setPinned,
  toggleGroupBy,
  openSettings,
  searchRequest,
  sidebarChrome,
  trackEntryClick,
  useRemoteAccess,
  usePanels,
  useEntryPins,
  useEntryActions,
  useShortcuts,
  usePanelInfo,
  useShellMode,
  toggleShellMode,
  t,
  renderSlot,
  useStore,
  actions,
  useNavTabs,
  renderFactorySlot,
}: SidebarRootComponentProps) {
  const panels = usePanels(snapshot => snapshot)
  const unpinned = useEntryPins(ids => ids)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const hasEntryActions = useEntryActions(registered => registered)
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  const searchShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.search'))
  const unifiedChrome = toggleGroupBy !== undefined
  // A page whose access snapshot excludes starting a Session offers no New Session affordance.
  const canStartSession = useRemoteAccess('session/create')
  const toggleLabel = collapsed ? t('toggle.open') : t('toggle.collapse')
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const shellMode = (useShellMode ?? useShellModeFallback)(s => s)
  const desktopTabs = !drawer && shellMode.desktopTabs
  const canToggleShellMode = !drawer && !windowsTitlebar && toggleShellMode !== undefined
    && (useShellMode === undefined || shellMode.capable)
  const persistentRail = unifiedChrome && !drawer && !windowsTitlebar
  const mainExpanded = !collapsed
  const bindSessionPane = useCallback((element: HTMLDivElement | null) => {
    if (element !== null) element.inert = collapsed
  }, [collapsed])
  // In desktopTabs or persistentRail mode, keep wide content mounted without
  // running the legacy 56px rail collapse timer.
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    if (drawer) { setSettled(collapsed); return }
    if (desktopTabs || persistentRail || windowsTitlebar) return
    if (!collapsed) { setSettled(false); return }
    const timer = window.setTimeout(() => { setSettled(true) }, COLLAPSE_SETTLE_MS)
    return () => { window.clearTimeout(timer) }
  }, [collapsed, drawer, desktopTabs, persistentRail, windowsTitlebar])
  const wide = persistentRail
    ? mainExpanded
    : (drawer || desktopTabs || (windowsTitlebar ? !collapsed : !collapsed || !settled))
  const [scrollHandoff] = useState(createScrollHandoff)
  const sectionHookContext = useMemo<SidebarSectionHookContext>(
    () => ({ useSectionScroller: scrollHandoff.useSectionScroller }), [scrollHandoff],
  )
  // The Windows titlebar hosts the New Session controls while the sidebar is collapsed.
  const openNewSession = (): void => {
    trackEntryClick({ menu_name: 'new_session', position: windowsTitlebar && collapsed ? 'titlebar' : 'sidebar' })
    startSession()
  }
  // The Windows caption menus occupy the strip to the right of these controls
  // (that is what --dsh-windows-menu-start reserves), so a right-side bubble
  // lands under their text. Below the caption is the only clear side.
  const captionTooltipSide = windowsTitlebar ? 'bottom' : 'right'
  // Freeze the content at its expanded width while it fades out (collapsed
  // && wide): the sliding column then clips it instead of reflowing it. The
  // rail layout (.collapsed styles) only applies once the fade settles.
  const lastWideWidth = useRef(width)
  if (drawer || !collapsed) lastWideWidth.current = width

  // A closed drawer returns to the static rail; only a live collapse fades it in.
  const animateRail = useRef(!collapsed)
  if (drawer || !collapsed) animateRail.current = !collapsed

  const navTabs = useNavTabs(rows => rows)
  const selectedTab = useStore(state => state.selectedTab)
  const activeTab = navTabs.some(row => row.id === selectedTab) ? selectedTab : SESSIONS_TAB_ID
  const pluginPage = navTabs.length > 0 && activeTab !== SESSIONS_TAB_ID
  const collapsedRef = useRef(collapsed)
  useLayoutEffect(() => { collapsedRef.current = collapsed }, [collapsed])
  const expandSidebar = useCallback(() => { if (collapsedRef.current) toggleSidebar() }, [toggleSidebar])

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [focusSearchOnExpand, setFocusSearchOnExpand] = useState(false)
  const unifiedSearchBtnRef = useRef<HTMLButtonElement>(null)
  const unifiedSearchRootRef = useRef<HTMLDivElement>(null)
  const unifiedSearchInputRef = useRef<HTMLInputElement>(null)
  const currentSearchRequest = useSyncExternalStore(
    searchRequest?.subscribe ?? noopSubscribe,
    () => searchRequest?.getSnapshot() ?? 0,
    () => searchRequest?.getSnapshot() ?? 0,
  )
  const lastHandledSearchRequest = useRef(currentSearchRequest)
  if (unifiedChrome && lastHandledSearchRequest.current !== currentSearchRequest) {
    lastHandledSearchRequest.current = currentSearchRequest
    if (currentSearchRequest !== 0) {
      if (!searchOpen) setSearchOpen(true)
      if (!wide) setFocusSearchOnExpand(true)
    }
  }
  useEffect(() => {
    if (!unifiedChrome || currentSearchRequest === 0) return
    if (pluginPage) actions.selectTab(SESSIONS_TAB_ID)
    if (!wide || unifiedSearchInputRef.current?.closest('[inert]') !== null) {
      setFocusSearchOnExpand(true)
      if (collapsed) toggleSidebar()
    } else {
      unifiedSearchInputRef.current?.focus({ preventScroll: true })
    }
  }, [unifiedChrome, currentSearchRequest])
  useEffect(() => {
    if (sidebarChrome === undefined) return
    if (!unifiedChrome || !desktopTabs) {
      sidebarChrome.bindSearchToggle(null)
      return
    }
    sidebarChrome.bindSearchToggle(() => {
      if (collapsed || !wide) {
        if (pluginPage) actions.selectTab(SESSIONS_TAB_ID)
        setSearchOpen(true)
        setFocusSearchOnExpand(true)
        if (collapsed) toggleSidebar()
        return
      }
      if (searchOpen) {
        setSearchQuery('')
        setSearchOpen(false)
      } else {
        if (pluginPage) actions.selectTab(SESSIONS_TAB_ID)
        setSearchOpen(true)
      }
    })
    return () => { sidebarChrome.bindSearchToggle(null) }
  }, [sidebarChrome, unifiedChrome, desktopTabs, collapsed, wide, searchOpen, pluginPage, actions, toggleSidebar])
  useEffect(() => {
    sidebarChrome?.setSearchOpen(desktopTabs && searchOpen && !collapsed)
  }, [sidebarChrome, desktopTabs, searchOpen, collapsed])
  useEffect(() => {
    sidebarChrome?.setCollapsed(collapsed)
  }, [sidebarChrome, collapsed])
  useEffect(() => {
    if (!unifiedChrome || !wide || !searchOpen) return
    if (focusSearchOnExpand && !persistentRail) {
      const timer = window.setTimeout(() => {
        unifiedSearchInputRef.current?.focus({ preventScroll: true })
        setFocusSearchOnExpand(false)
      }, 300)
      return () => { window.clearTimeout(timer) }
    }
    unifiedSearchInputRef.current?.focus({ preventScroll: true })
    if (focusSearchOnExpand) setFocusSearchOnExpand(false)
    return undefined
  }, [unifiedChrome, wide, searchOpen, focusSearchOnExpand, persistentRail])
  useEffect(() => {
    if (!unifiedChrome || !wide || !searchOpen || focusSearchOnExpand) return
    const onOutsideClick = (event: MouseEvent): void => {
      if (!(event.target instanceof Node)) return
      if (unifiedSearchRootRef.current?.contains(event.target) === true) return
      if (unifiedSearchBtnRef.current?.contains(event.target) === true) return
      if (event.target instanceof Element && event.target.closest('[data-dsh-sidebar-search]') !== null) return
      unifiedSearchInputRef.current?.blur()
      if (searchQuery.trim() !== '') return
      setSearchOpen(false)
    }
    document.addEventListener('click', onOutsideClick)
    return () => { document.removeEventListener('click', onOutsideClick) }
  }, [unifiedChrome, wide, searchOpen, focusSearchOnExpand, searchQuery])
  const clearUnifiedSearch = useCallback((): void => {
    setSearchQuery('')
    setSearchOpen(false)
  }, [])

  // Scrollbars in the column follow the pointer: .quietBars rebinds them away
  // whenever the pointer is outside, and its stylesheet owns the delay and
  // fade, so a pointer that returns before the fade starts sees no change.
  const column = useRef<HTMLDivElement>(null)
  const sidebarFocus = useRef<Element | null>(null)
  useModalLayer(column, drawer && !collapsed, toggleSidebar)
  useLayoutEffect(() => {
    if (!collapsed) return
    const controlled = sidebarFocus.current?.getAttribute('aria-controls')?.split(/\s+/) ?? []
    const ownsMenuFocus = controlled.some(id => document.getElementById(id)?.contains(document.activeElement))
    if (sidebarFocus.current !== document.activeElement && !ownsMenuFocus) return
    if (desktopTabs && sidebarChrome?.focusControl('toggle') === true) return
    const opener = (drawer
      ? column.current?.ownerDocument.querySelector<HTMLElement>('[data-sidebar-opener]')
      : column.current?.querySelector<HTMLElement>('[data-sidebar-toggle]'))
      ?? column.current?.ownerDocument.querySelector<HTMLElement>('[data-sidebar-opener]')
    if (opener != null && !isBehindModal(opener)) focusWithoutRing(opener, { preventScroll: true })
  }, [drawer, collapsed, desktopTabs, sidebarChrome])
  const [pointerInside, setPointerInside] = useState(false)

  const buildVersion = localBuildVersion()
  // The local-build fallbacks copy the badge text; the brand button below
  // skips New Session for clicks inside them. The click still bubbles, so
  // document-level outside-click listeners see it.
  // Each successful copy bumps the key so a repeated copy replays the toast.
  const [copiedToast, setCopiedToast] = useState<number | null>(null)
  const copyVersion = (version: string) => (): void => {
    void writeClipboard(version).then((ok) => {
      if (ok) setCopiedToast(seq => (seq ?? 0) + 1)
    })
  }

  const darwinDesktop = isDarwinDesktop()
  // Rail resting state is the brand mark; hovering or focusing swaps in the panel icon
  // (the expand affordance, figma sidebar-hover flow). Expanded it is a plain
  // panel icon.
  const toggle = (
    <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} delayMs={500} side={captionTooltipSide} portal={drawer}>
      <button
        data-sidebar-toggle
        data-modal-autofocus={drawer || undefined}
        type="button"
        className={clsx(css.iconButton, css.toggle)}
        aria-label={toggleLabel}
        aria-keyshortcuts={shortcut?.aria}
        data-dsh-sidebar-toggle
        onClick={() => { toggleSidebar() }}
      >
        {!wide && !unifiedChrome && (
          <span className={css.railMark} aria-hidden="true">
            {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24} /> })}
          </span>
        )}
        {/* Rail icons render at 18 (figma rail spec); unified top strip matches desktopTopbar's 15px icons. */}
        <IconPanelLeftOutlineRegular className={css.panelIcon} size={unifiedChrome && wide ? 15 : (wide || windowsTitlebar ? 16 : 18)} />
        {!wide && renderSlot('sidebar.toggle.badge', {})}
      </button>
    </Tooltip>
  )
  const unifiedSearchBtn = (
    <Tooltip label={t('search.aria')} shortcutKeys={searchShortcut?.keys} delayMs={500} side={captionTooltipSide} portal={drawer}>
      <button
        ref={unifiedSearchBtnRef}
        type="button"
        className={clsx(css.iconButton, searchOpen && css.topBtnOpen)}
        data-dsh-sidebar-search="true"
        aria-label={t('search.aria')}
        aria-keyshortcuts={searchShortcut?.aria}
        aria-expanded={searchOpen}
        onClick={() => {
          if (searchOpen) {
            clearUnifiedSearch()
          } else {
            if (pluginPage) actions.selectTab(SESSIONS_TAB_ID)
            setSearchOpen(true)
          }
        }}
      >
        <IconSearchOutlineRegular size={15} />
      </button>
    </Tooltip>
  )

  // Both sidebar layouts use the same draggable rows. In tabs mode the frame
  // owns the unified controls; a collapsed persistent pane leaves them to the rail or frame.
  const headerControls = unifiedChrome && wide ? (
    <div className={css.topActions}>
      {unifiedSearchBtn}
      {toggle}
    </div>
  ) : toggle
  const headerRows = (
    <>
      {(!unifiedChrome || !desktopTabs) && darwinDesktop && (
        <div
          className={css.topStrip}
          data-window-drag
          data-dsh-sidebar-top-strip={unifiedChrome && wide ? 'true' : undefined}
        >
          {headerControls}
        </div>
      )}
      {(!unifiedChrome || (!desktopTabs && !darwinDesktop)) && (
        <div
          className={css.logoRow}
          data-window-drag
          data-dsh-sidebar-top-strip={unifiedChrome && wide ? 'true' : undefined}
          data-dsh-sidebar-brand={!unifiedChrome || undefined}
        >
          {unifiedChrome ? headerControls : (
            <>
              {/* Expanded, the brand doubles as a New Session shortcut while the
                  access snapshot allows `session/create` — except on
                  macOS, where it stays part of the logo row's window-drag surface
                  (the drag-row controls rule would subtract a button);
                  the collapsed rail's logo is the expand toggle below instead.
                  Mouse clicks on the local-build fallbacks copy the version instead. */}
              {wide && (() => {
                const identity = (
                  <span className={css.brandIdentity} aria-hidden="true" data-dsh-sidebar-brand-identity>
                    <span className={css.brandMark}>
                      {renderSlot('sidebar.brand.mark', { size: 24 }, {
                        fallback: buildVersion === undefined
                          ? <FishLogo size={24} />
                          : <span className={css.copyVersion} data-copy-version onClick={copyVersion(buildVersion)}><FishLogo size={24} /></span>,
                      })}
                    </span>
                    <span className={css.brandName}>
                      {renderSlot('sidebar.brand.name', {}, {
                        fallback: buildVersion === undefined
                          ? <span className={css.fallbackBrandName}>{t('brand.localBuild')}</span>
                          : (
                            <span className={clsx(css.localBuildBrand, css.copyVersion)} data-copy-version onClick={copyVersion(buildVersion)}>
                              <span className={css.localBuildTitle}>{t('brand.localBuild')}</span>
                              <span className={css.buildVersion}>{buildVersion}</span>
                            </span>
                          ),
                      })}
                    </span>
                  </span>
                )
                return darwinDesktop || !canStartSession
                  ? <span className={clsx(css.brand, css.wide)}>{identity}</span>
                  : (
                    <button
                      type="button"
                      className={clsx(css.brand, css.wide)}
                      aria-label={t('session.new.label')}
                      aria-keyshortcuts={newShortcut?.aria}
                      onClick={(event) => {
                        if ((event.target as Element).closest('[data-copy-version]') !== null) return
                        openNewSession()
                      }}
                    >
                      {identity}
                    </button>
                  )
              })()}
              {!darwinDesktop && toggle}
            </>
          )}
        </div>
      )}
    </>
  )

  // The label fades before the hover/focus shortcut, including on translucent backgrounds.
  // Expanded, the button carries its own label — tooltip only on the rail.
  const renderNewSessionRow = (rowWide: boolean) => (
    <div className={css.newSessionRow}>
      {renderSlot('sidebar.session.action', { wide: rowWide }, {
        children: (
          <Tooltip label={t('session.new.label')} shortcutKeys={newShortcut?.keys} delayMs={500} side={captionTooltipSide} disabled={rowWide}>
            <button
              type="button"
              className={css.newSession}
              data-dsh-sidebar-new
              aria-label={t('session.new.label')}
              aria-keyshortcuts={newShortcut?.aria}
              onClick={openNewSession}
            >
              <span className={css.newSessionLabelMask}><span className={css.newSessionContent}>
                {rowWide
                  ? <IconNewChatOutlineMedium size={14} />
                  : <IconNewChatOutlineRegular size={windowsTitlebar ? 16 : 18} />}
                {rowWide && <span className={clsx(css.newSessionLabel, css.wide)}>{t('session.new')}</span>}
              </span></span>
              {rowWide && newShortcut !== undefined && newShortcut.keys.length > 0 && <span className={css.newSessionShortcut} aria-hidden="true">
                <ShortcutKeys keys={newShortcut.keys} />
              </span>}
            </button>
          </Tooltip>
        ),
      })}
    </div>
  )

  // The persistent list stays wide even as the navigation rail collapses. Its
  // own subscriptions still drive row and locale changes, independent of chrome.
  const visibleQuery = searchOpen ? searchQuery : ''
  const persistentRegion = useMemo(() => !persistentRail ? null : (
    <div className={css.scrollRegion}>
      <div
        ref={scrollHandoff.bindViewportRef}
        className={css.scrollArea}
        data-sidebar-scrollport=""
      >
        <div className={css.regionArea}>
          {pluginPage ? renderSlot('sidebar.page', { wide: true, expandSidebar }, { entryKey: activeTab }) : (
            <>
              <div className={css.sectionsBefore} data-sidebar-sections-before>
                {renderSlot('sidebar.sections.before', {
                  wide: true,
                  expandSidebar,
                  searchQuery: visibleQuery,
                  clearSearch: clearUnifiedSearch,
                })}
              </div>
              <div className={css.workspacesSlot} data-sidebar-workspaces>
                {renderSlot('sidebar.workspaces', {
                  wide: true,
                  expandSidebar,
                  searchQuery: visibleQuery,
                  clearSearch: clearUnifiedSearch,
                }, { hookContext: sectionHookContext })}
              </div>
              <div className={css.sectionsAfter} data-sidebar-sections-after>
                {renderSlot('sidebar.sections.after', { wide: true, expandSidebar })}
              </div>
            </>
          )}
        </div>
      </div>
      <span className={css.scrollFade} aria-hidden="true" />
    </div>
  ), [persistentRail, scrollHandoff, renderSlot, expandSidebar, pluginPage, activeTab, visibleQuery,
    clearUnifiedSearch, sectionHookContext])

  if (persistentRail) {
    const pinnedPanels = panels.filter(({ id }) => id === FIXED_PANEL_ID || !hasEntryActions || !unpinned.includes(id))
    const priorityOrder = ['schedules', 'projects', 'plugins']
    const sortedPanels = [...pinnedPanels].sort((a, b) => {
      const ai = priorityOrder.indexOf(a.id)
      const bi = priorityOrder.indexOf(b.id)
      if (ai !== -1 || bi !== -1) {
        if (ai === -1) return 1
        if (bi === -1) return -1
        return ai - bi
      }
      return a.order - b.order
    })
    const hasProjectsPanel = sortedPanels.some(p => p.id === 'projects')
    const schedulesPanel = sortedPanels.find(p => p.id === 'schedules')
    const restPanels = sortedPanels.filter(p => p.id !== 'schedules')
    const homeActive = activePanelId === null && !pluginPage
    const openHome = (): void => {
      if (activePanelId !== null) {
        if (selectHome !== undefined) selectHome()
        else (selectPanel as (id: MainPanelId | null) => void)(null)
      }
      if (pluginPage) actions.selectTab(SESSIONS_TAB_ID)
      if (activePanelId === null && !pluginPage && collapsed) toggleSidebar()
    }
    return (
      <div
        ref={column}
        onFocusCapture={(event) => { sidebarFocus.current = event.target }}
        className={clsx(
          css.root,
          css.persistentRoot,
          !mainExpanded && css.persistentCollapsed,
          !pointerInside && css.quietBars,
        )}
        data-dsh-sidebar
        data-dsh-persistent-rail="true"
        data-desktop-tabs-active={desktopTabs || undefined}
        onPointerEnter={() => { setPointerInside(true) }}
        onPointerLeave={() => { setPointerInside(false) }}
      >
        <aside
          className={css.persistentRail}
          data-dsh-persistent-rail-bar="true"
          aria-label={t('navigation.label')}
        >
          {!desktopTabs && (
            <div className={css.railTop} data-window-drag>
              {!mainExpanded && !darwinDesktop && toggle}
            </div>
          )}
          <nav className={css.railNav} aria-label={t('panels.label')}>
            <Tooltip label={t('rail.home')} side="right" delayMs={500} portal>
              <button
                type="button"
                className={clsx(css.railBtn, homeActive && css.railBtnActive)}
                data-dsh-rail-home="true"
                aria-label={t('rail.home')}
                aria-current={homeActive ? 'page' : undefined}
                onClick={openHome}
              >
                <span className={css.railGlyph} aria-hidden="true">
                  <HomeIcon active={homeActive} />
                </span>
              </button>
            </Tooltip>
            {schedulesPanel && (
              <RailPanelButton
                key={schedulesPanel.id}
                id={schedulesPanel.id}
                label={schedulesPanel.label}
                usePanelInfo={usePanelInfo}
                selectPanel={selectPanel}
                trackEntryClick={trackEntryClick}
                renderFactorySlot={renderFactorySlot}
              />
            )}
            {!hasProjectsPanel && openSettings !== undefined && (
              <Tooltip label={t('dock.projects')} side="right" delayMs={500} portal>
                <button
                  type="button"
                  className={css.railBtn}
                  data-dsh-dock-projects="true"
                  aria-label={t('dock.projects')}
                  onClick={() => { openSettings('remote-workspace') }}
                >
                  <span className={css.railGlyph} aria-hidden="true">
                    <IconBranchOutlineRegular size={18} />
                  </span>
                </button>
              </Tooltip>
            )}
            {restPanels.map(({ id, label }) => (
              <RailPanelButton
                key={id}
                id={id}
                label={label}
                usePanelInfo={usePanelInfo}
                selectPanel={selectPanel}
                trackEntryClick={trackEntryClick}
                renderFactorySlot={renderFactorySlot}
              />
            ))}
            {hasEntryActions && (
              <PanelMoreMenu
                wide={false}
                rail
                label={t('panels.more')}
                entries={panels.filter(({ id }) => id !== FIXED_PANEL_ID)
                  .map(({ id, label }) => ({ id, label, pinned: !unpinned.includes(id), active: id === activePanelId }))}
                onOpen={(id) => {
                  const entry = officialEntry(id)
                  if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar_more' })
                  const panel = panels.find(candidate => candidate.id === id)
                  if (panel !== undefined) selectPanel(panel.id)
                }}
                onPinnedChange={setPinned}
                trackEntryClick={trackEntryClick}
                renderSlot={renderSlot}
              />
            )}
          </nav>
          <div className={css.railSpacer} aria-hidden="true" />
          <div className={css.railFoot} data-dsh-sidebar-dock="true">
            <div className={css.railFooterActions}>
              {renderSlot('sidebar.footer.action', { wide: false })}
            </div>
            {canToggleShellMode && (
              <Tooltip
                label={desktopTabs ? t('layout.switchToClassic') : t('layout.switchToTabbed')}
                side="right"
                delayMs={500}
                portal
              >
                <button
                  type="button"
                  className={css.railBtn}
                  data-dsh-shell-mode-toggle="true"
                  data-shell-mode={desktopTabs ? 'tabs' : 'classic'}
                  aria-label={desktopTabs ? t('layout.switchToClassic') : t('layout.switchToTabbed')}
                  onClick={() => { toggleShellMode() }}
                >
                  <span className={css.railGlyph} aria-hidden="true">
                    {desktopTabs
                      ? <IconLayoutClassicOutline16 size={18} />
                      : <IconLayoutTabsOutline16 size={18} />}
                  </span>
                </button>
              </Tooltip>
            )}
            <div className={css.railSettings}>
              {renderSlot('sidebar.settings', { wide: false })}
            </div>
          </div>
        </aside>
        <div ref={bindSessionPane} className={clsx(css.sessionPane, !mainExpanded && lastWideWidth.current > width && css.parkedPane)}
          hidden={!mainExpanded} style={!mainExpanded && lastWideWidth.current > width
            ? { width: lastWideWidth.current - width } : undefined}>
          {mainExpanded ? headerRows : !desktopTabs && <div className={css.collapsedHeaderSpace} />}
          {searchOpen && (
            <div ref={unifiedSearchRootRef} className={css.unifiedSearchWrap} data-dsh-sidebar-search-bar="true">
              <div className={css.unifiedSearchBox}>
                <span className={css.unifiedSearchIcon} aria-hidden="true">
                  <IconSearchOutlineRegular size={14} />
                </span>
                <input
                  ref={unifiedSearchInputRef}
                  type="text"
                  className={css.unifiedSearchInput}
                  placeholder={t('search.placeholder')}
                  aria-label={t('search.aria')}
                  maxLength={500}
                  value={searchQuery}
                  onChange={(event) => { setSearchQuery(event.target.value) }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Escape') return
                    event.preventDefault()
                    clearUnifiedSearch()
                    if (desktopTabs && sidebarChrome?.focusControl('search') === true) return
                    unifiedSearchBtnRef.current?.focus({ preventScroll: true })
                  }}
                />
                {searchQuery !== '' && (
                  <button
                    type="button"
                    className={css.unifiedSearchClear}
                    aria-label={t('search.clear')}
                    onClick={(event) => {
                      event.stopPropagation()
                      setSearchQuery('')
                      unifiedSearchInputRef.current?.focus({ preventScroll: true })
                    }}
                  >
                    <IconCloseFillRegular size={14} />
                  </button>
                )}
              </div>
            </div>
          )}
          {navTabs.length > 0 && (
            <div className={css.tabList} role="tablist" aria-label={t('tab.sessions')}>
              <button
                type="button"
                className={clsx(css.tab, activeTab === SESSIONS_TAB_ID && css.tabActive)}
                role="tab"
                aria-label={t('tab.sessions')}
                aria-selected={activeTab === SESSIONS_TAB_ID}
                onClick={() => { actions.selectTab(SESSIONS_TAB_ID) }}
              >
                <IconNewChatOutlineRegular size={14} />
                <span className={clsx(css.tabLabel, css.wide)}>{t('tab.sessions')}</span>
              </button>
              {navTabs.map(row => (
                <button
                  key={row.id}
                  type="button"
                  className={clsx(css.tab, activeTab === row.id && css.tabActive)}
                  role="tab"
                  aria-label={row.label}
                  aria-selected={activeTab === row.id}
                  onClick={() => { actions.selectTab(row.id) }}
                >
                  <IconAgentPresetOutlineRegular size={14} />
                  <span className={clsx(css.tabLabel, css.wide)}>{row.label}</span>
                </button>
              ))}
            </div>
          )}
          {canStartSession && renderNewSessionRow(true)}
          {persistentRegion}
        </div>
        {copiedToast !== null && (
          <Toast key={copiedToast} tone="success" text={t('version.copied')} onDone={() => { setCopiedToast(null) }} />
        )}
      </div>
    )
  }

  return (
    <div
      ref={column}
      onFocusCapture={(event) => { sidebarFocus.current = event.target }}
      role={drawer ? 'dialog' : undefined}
      data-shortcut-modal={drawer ? 'sidebar' : undefined}
      aria-modal={drawer && !collapsed ? true : undefined}
      aria-label={drawer ? t('navigation.label') : undefined}
      tabIndex={drawer ? -1 : undefined}
      className={clsx(
        css.root, !wide && css.collapsed, !wide && animateRail.current && css.railIn,
        !drawer && !desktopTabs && collapsed && wide && css.fading, !pointerInside && css.quietBars,
      )}
      style={wide ? { width: !drawer && collapsed ? lastWideWidth.current : width } : undefined}
      data-dsh-sidebar
      data-desktop-tabs-active={desktopTabs || undefined}
      onPointerEnter={() => { setPointerInside(true) }}
      onPointerLeave={() => { setPointerInside(false) }}
    >
      {headerRows}
      {unifiedChrome && wide && searchOpen && (
        <div ref={unifiedSearchRootRef} className={css.unifiedSearchWrap} data-dsh-sidebar-search-bar="true">
          <div className={css.unifiedSearchBox}>
            <span className={css.unifiedSearchIcon} aria-hidden="true">
              <IconSearchOutlineRegular size={14} />
            </span>
            <input
              ref={unifiedSearchInputRef}
              type="text"
              className={css.unifiedSearchInput}
              placeholder={t('search.placeholder')}
              aria-label={t('search.aria')}
              maxLength={500}
              value={searchQuery}
              onChange={(event) => { setSearchQuery(event.target.value) }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return
                event.preventDefault()
                clearUnifiedSearch()
                if (desktopTabs && sidebarChrome?.focusControl('search') === true) return
                unifiedSearchBtnRef.current?.focus({ preventScroll: true })
              }}
            />
            {searchQuery !== '' && (
              <button
                type="button"
                className={css.unifiedSearchClear}
                aria-label={t('search.clear')}
                onClick={(event) => {
                  event.stopPropagation()
                  setSearchQuery('')
                  unifiedSearchInputRef.current?.focus({ preventScroll: true })
                }}
              >
                <IconCloseFillRegular size={14} />
              </button>
            )}
          </div>
        </div>
      )}

      {navTabs.length > 0 && (
        <div className={css.tabList} role="tablist" aria-label={t('tab.sessions')}>
          <button
            type="button"
            className={clsx(css.tab, activeTab === SESSIONS_TAB_ID && css.tabActive)}
            role="tab"
            aria-label={t('tab.sessions')}
            aria-selected={activeTab === SESSIONS_TAB_ID}
            onClick={() => { actions.selectTab(SESSIONS_TAB_ID) }}
          >
            <IconNewChatOutlineRegular size={wide ? 14 : 18} />
            {wide && <span className={clsx(css.tabLabel, css.wide)}>{t('tab.sessions')}</span>}
          </button>
          {navTabs.map(row => (
            <button
              key={row.id}
              type="button"
              className={clsx(css.tab, activeTab === row.id && css.tabActive)}
              role="tab"
              aria-label={row.label}
              aria-selected={activeTab === row.id}
              onClick={() => { actions.selectTab(row.id) }}
            >
              <IconAgentPresetOutlineRegular size={wide ? 14 : 18} />
              {wide && <span className={clsx(css.tabLabel, css.wide)}>{row.label}</span>}
            </button>
          ))}
        </div>
      )}

      {canStartSession && renderNewSessionRow(wide)}

      <div className={css.scrollRegion}>
        <div
          ref={scrollHandoff.bindViewportRef}
          className={css.scrollArea}
          data-sidebar-scrollport={wide ? '' : undefined}
        >
          {!wide && panels.length > 0 && (
            <nav className={css.panelList} aria-label={t('panels.label')}>
              {panels.filter(({ id }) => id === FIXED_PANEL_ID || !hasEntryActions || !unpinned.includes(id)).map(({ id, label }) => (
                <PanelRow
                  key={id}
                  id={id}
                  label={label}
                  wide={wide}
                  unpinLabel={t('panels.unpin', { name: label })}
                  unpinTooltip={t('panels.unpinTooltip')}
                  canUnpin={hasEntryActions && id !== FIXED_PANEL_ID}
                  setPinned={setPinned}
                  usePanelInfo={usePanelInfo}
                  selectPanel={selectPanel}
                  trackEntryClick={trackEntryClick}
                  renderFactorySlot={renderFactorySlot}
                />
              ))}
              {hasEntryActions && (
                <PanelMoreMenu
                  wide={wide}
                  label={t('panels.more')}
                  entries={panels.filter(({ id }) => id !== FIXED_PANEL_ID)
                    .map(({ id, label }) => ({ id, label, pinned: !unpinned.includes(id), active: id === activePanelId }))}
                  onOpen={(id) => {
                    const entry = officialEntry(id)
                    if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar_more' })
                    const panel = panels.find(candidate => candidate.id === id)
                    if (panel !== undefined) selectPanel(panel.id)
                  }}
                  onPinnedChange={setPinned}
                  trackEntryClick={trackEntryClick}
                  renderSlot={renderSlot}
                />
              )}
            </nav>
          )}
          <div className={css.regionArea}>
            {pluginPage ? renderSlot('sidebar.page', { wide, expandSidebar }, { entryKey: activeTab }) : (
              <>
                <div className={css.sectionsBefore} data-sidebar-sections-before>
                  {renderSlot('sidebar.sections.before', {
                    wide,
                    expandSidebar,
                    ...(unifiedChrome ? { searchQuery: searchOpen ? searchQuery : '', clearSearch: clearUnifiedSearch } : {}),
                  })}
                </div>
                <div className={css.workspacesSlot} data-sidebar-workspaces>
                  {renderSlot('sidebar.workspaces', {
                    wide,
                    expandSidebar: () => { if (collapsed) toggleSidebar() },
                    ...(unifiedChrome ? { searchQuery: searchOpen ? searchQuery : '', clearSearch: clearUnifiedSearch } : {}),
                  }, { hookContext: sectionHookContext })}
                </div>
                <div className={css.sectionsAfter} data-sidebar-sections-after>
                  {renderSlot('sidebar.sections.after', { wide, expandSidebar })}
                </div>
              </>
            )}
          </div>
        </div>
        <span className={css.scrollFade} aria-hidden="true" />
      </div>

      {copiedToast !== null && (
        <Toast key={copiedToast} tone="success" text={t('version.copied')} onDone={() => { setCopiedToast(null) }} />
      )}

      {/* Expanded mode collapses footer navigation into the 48px Capy horizontal dock:
          left rounded-square avatar launcher + right monochrome utility controls. */}
      <div className={css.footArea} data-dsh-sidebar-dock={wide ? 'true' : undefined}>
        {wide ? (
          <>
            <div className={css.settingsArea}>
              {renderSlot('sidebar.settings', { wide, docked: toggleGroupBy !== undefined })}
            </div>
            <div className={css.dockStrip}>
              {canToggleShellMode && (
                <Tooltip
                  label={desktopTabs ? t('layout.switchToClassic') : t('layout.switchToTabbed')}
                  side="top"
                  delayMs={500}
                  portal
                >
                  <button
                    type="button"
                    className={css.dockBtn}
                    data-dsh-shell-mode-toggle="true"
                    data-shell-mode={desktopTabs ? 'tabs' : 'classic'}
                    aria-label={desktopTabs ? t('layout.switchToClassic') : t('layout.switchToTabbed')}
                    onClick={() => { toggleShellMode() }}
                  >
                    <span className={css.dockGlyph} aria-hidden="true">
                      {desktopTabs
                        ? <IconLayoutClassicOutline16 size={15} />
                        : <IconLayoutTabsOutline16 size={15} />}
                    </span>
                  </button>
                </Tooltip>
              )}
              {panels.length > 0 && (() => {
                const pinnedPanels = panels.filter(({ id }) => id === FIXED_PANEL_ID || !hasEntryActions || !unpinned.includes(id))
                const priorityOrder = ['schedules', 'projects', 'plugins']
                const sorted = [...pinnedPanels].sort((a, b) => {
                  const ai = priorityOrder.indexOf(a.id)
                  const bi = priorityOrder.indexOf(b.id)
                  if (ai !== -1 || bi !== -1) {
                    if (ai === -1) return 1
                    if (bi === -1) return -1
                    return ai - bi
                  }
                  return a.order - b.order
                })
                const hasProjectsPanel = sorted.some(p => p.id === 'projects')
                const schedulesPanel = sorted.find(p => p.id === 'schedules')
                const restPanels = sorted.filter(p => p.id !== 'schedules')
                return (
                  <nav className={css.dockPanels} aria-label={t('panels.label')}>
                    {schedulesPanel && (
                      <DockPanelButton
                        key={schedulesPanel.id}
                        id={schedulesPanel.id}
                        label={schedulesPanel.label}
                        usePanelInfo={usePanelInfo}
                        selectPanel={selectPanel}
                        trackEntryClick={trackEntryClick}
                        renderFactorySlot={renderFactorySlot}
                      />
                    )}
                    {!hasProjectsPanel && openSettings !== undefined && toggleGroupBy !== undefined && (
                      <Tooltip label={t('dock.projects')} side="top" delayMs={500} portal>
                        <button
                          type="button"
                          className={css.dockBtn}
                          data-dsh-dock-projects="true"
                          aria-label={t('dock.projects')}
                          onClick={() => { openSettings('remote-workspace') }}
                        >
                          <span className={css.dockGlyph} aria-hidden="true">
                            <IconBranchOutlineRegular size={16} />
                          </span>
                        </button>
                      </Tooltip>
                    )}
                    {restPanels.map(({ id, label }) => (
                      <DockPanelButton
                        key={id}
                        id={id}
                        label={label}
                        usePanelInfo={usePanelInfo}
                        selectPanel={selectPanel}
                        trackEntryClick={trackEntryClick}
                        renderFactorySlot={renderFactorySlot}
                      />
                    ))}
                    {hasEntryActions && (
                      <PanelMoreMenu
                        wide={wide}
                        compact
                        label={t('panels.more')}
                        entries={panels.filter(({ id }) => id !== FIXED_PANEL_ID)
                          .map(({ id, label }) => ({ id, label, pinned: !unpinned.includes(id), active: id === activePanelId }))}
                        onOpen={(id) => {
                          const entry = officialEntry(id)
                          if (entry !== undefined) trackEntryClick({ menu_name: entry, position: 'sidebar_more' })
                          const panel = panels.find(candidate => candidate.id === id)
                          if (panel !== undefined) selectPanel(panel.id)
                        }}
                        onPinnedChange={setPinned}
                        trackEntryClick={trackEntryClick}
                        renderSlot={renderSlot}
                      />
                    )}
                  </nav>
                )
              })()}
              {panels.length === 0 && openSettings !== undefined && toggleGroupBy !== undefined && (
                <Tooltip label={t('dock.projects')} side="top" delayMs={500} portal>
                  <button
                    type="button"
                    className={css.dockBtn}
                    data-dsh-dock-projects="true"
                    aria-label={t('dock.projects')}
                    onClick={() => { openSettings('remote-workspace') }}
                  >
                    <span className={css.dockGlyph} aria-hidden="true">
                      <IconBranchOutlineRegular size={16} />
                    </span>
                  </button>
                </Tooltip>
              )}
              <div className={css.footerActions}>
                {renderSlot('sidebar.footer.action', { wide })}
              </div>
            </div>
          </>
        ) : (
          <>
            <div className={css.footerActions}>
              {renderSlot('sidebar.footer.action', { wide })}
            </div>
            <div className={css.settingsArea}>
              {renderSlot('sidebar.settings', { wide })}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
