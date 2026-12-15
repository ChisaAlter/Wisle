/** Strict per-session header/body content inserted into the resident conversation layout. */

import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import {
  Button, IconEllipsisOutlineRegular, IconPanelBottomOutline16, IconPanelRightOutline16, Menu, MenuSurface, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/types'
import type {
  LayoutChromeSnapshot, ShellModeSnapshot, UseLayoutChrome, UseShellMode,
} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  ConversationSessionHeaderSlotProps, ConversationSessionSlotProps, ConversationViewActionsOwnerProps,
} from '../contract/slots.ts'
import { resolveActiveView } from '../view-selection.ts'
import { FIXED_VIEW_ID } from '../view-pins.ts'
import { DefaultConversationViews } from './DefaultConversationViews.tsx'
import css from './ConversationRoot.module.css'

/** Full props composed from the strict session body contract. */
export type ConversationSessionProps = ConversationSessionSlotProps

/** Full props composed from the strict session header contract. */
export type ConversationSessionHeaderProps = ConversationSessionHeaderSlotProps

const FALLBACK_SHELL_MODE: ShellModeSnapshot = { mode: 'classic', capable: false, desktopTabs: false }
const useShellModeFallback: UseShellMode = selector => selector(FALLBACK_SHELL_MODE)
const FALLBACK_LAYOUT_CHROME: LayoutChromeSnapshot = { rightbarShown: false, terminalDrawerOpen: false }
const useLayoutChromeFallback: UseLayoutChrome = selector => selector(FALLBACK_LAYOUT_CHROME)

type ViewsMoreMenuProps =
  Omit<ConversationViewActionsOwnerProps, 'onDismiss'>
  & Pick<ConversationSessionHeaderSlotProps, 'renderSlot'>
  & { readonly label: string; readonly current: boolean }

/** The View tab row's More launcher; its menu rows come from `conversation.session.header.views.actions`. */
function ViewsMoreMenu({ label, current, entries, onOpen, onPinnedChange, renderSlot }: ViewsMoreMenuProps) {
  const [open, setOpen] = useState(false)
  const onDismiss = (): void => { setOpen(false) }
  return (
    <Menu open={open} onClose={onDismiss} portal autoFocus className={css.viewsMoreAnchor} listClassName={css.viewsMoreMenu}
      anchor={(
        <Tooltip label={label} portal>
          <Button size="sm" className={clsx(css.viewsMore, current && css.viewsMoreActive)} aria-label={label} aria-haspopup="menu" aria-expanded={open}
            onClick={() => { setOpen(value => !value) }}>
            <IconEllipsisOutlineRegular size={13} />
          </Button>
        </Tooltip>
      )}>
      {renderSlot('conversation.session.header.views.actions', { entries, onOpen, onPinnedChange, onDismiss })}
    </Menu>
  )
}

/** Approximate 13px text advance: full-width glyphs take one em, other glyphs about half. */
const WIDE_GLYPH = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u
const WIDE_GLYPH_WIDTH = 13
const NARROW_GLYPH_WIDTH = 7
/** Mirrors the `.tabLabel` max-width in `ConversationRoot.module.css`. */
const TAB_LABEL_MAX_WIDTH = 88

/** Estimate whether a View tab label exceeds its 88px cell. */
function labelNeedsTooltip(label: string): boolean {
  let width = 0
  for (const glyph of label) width += WIDE_GLYPH.test(glyph) ? WIDE_GLYPH_WIDTH : NARROW_GLYPH_WIDTH
  return width > TAB_LABEL_MAX_WIDTH
}

/** One View tab label; its full-name tooltip is offered only when the text is expected to overflow. */
function ViewTabLabel({ label }: { readonly label: string }) {
  return (
    <Tooltip label={label} portal disabled={!labelNeedsTooltip(label)}>
      <span className={css.tabLabel}>{label}</span>
    </Tooltip>
  )
}

interface Breadcrumb {
  readonly id: SessionId
  readonly displayTitle: string
  readonly subagent: boolean
  readonly managed: boolean
}

function deriveAncestry(list: SessionListState, id: SessionId): readonly Breadcrumb[] {
  const chain: Breadcrumb[] = []
  const seen = new Set<SessionId>()
  let cursor: SessionId | undefined = id
  while (cursor !== undefined) {
    if (seen.has(cursor)) break
    seen.add(cursor)
    const summary: SessionSummary | undefined = list.byId[cursor]
    if (summary === undefined) break
    chain.unshift({
      id: summary.id,
      displayTitle: summary.displayTitle,
      subagent: summary.origin === 'subagent',
      managed: summary.presentation?.composer === 'managed',
    })
    if (summary.origin !== 'subagent') break
    cursor = summary.parentId
  }
  return chain
}

function equalBreadcrumbs(left: readonly Breadcrumb[], right: readonly Breadcrumb[]): boolean {
  return left.length === right.length
    && left.every((item, index) => {
      const other = right.at(index)
      return other !== undefined && item.id === other.id && item.displayTitle === other.displayTitle
        && item.managed === other.managed
    })
}

/**
 * Renders Session header chrome above the resident conversation scrollport.
 * In desktop tabs mode, owns the single-row 44px card header, segmented view pills,
 * the on-demand 252px vertical MenuSurface command palette (`···`), and the right
 * inspector toggle (`◧`) — completely eliminating orphan header buttons on non-session
 * panels and eliminating cross-scope DOM portals.
 * @param props - Strict Session store, view ledger, navigation, render, and locale shares.
 * @returns Session identity and tools with the original view tabs below.
 */
/** Remember the last measured tab-row budget per center column and header mode across session switches. */
const tabRowLimits = new WeakMap<Element, { desktop?: number; stacked?: number }>()

function budgetForRowWidth(width: number): number {
  return Math.max(1, Math.floor((width - 48) / 120))
}

function initialTabViewLimit(desktopTabs: boolean): number {
  if (typeof document !== 'undefined') {
    const center = document.querySelector('[data-dsh-frame-region="center"]')
    const cached = center === null ? undefined : tabRowLimits.get(center)?.[desktopTabs ? 'desktop' : 'stacked']
    if (cached !== undefined) return cached
  }
  const viewportWidth = typeof window === 'undefined' || window.innerWidth <= 0 ? 1024 : window.innerWidth
  return budgetForRowWidth(viewportWidth)
}

export function ConversationSessionHeader({
  sessionId, useSession, useSessions, useConversation, useConversationViews, useViewTabs,
  useStore, renderSlot, renderFactorySlot, open, useContextMenu, selectView, setPinned, t,
  useEntryPins, useEntryActions, useShellMode, useLayoutChrome, toggleRightbar,
  toggleTerminalDrawer, renderDesktopTrailing,
}: ConversationSessionHeaderProps) {
  const { getTriggerProps } = useContextMenu()
  const tabs = useConversationViews(value => value)
  const showTabs = useViewTabs(value => value)
  const selectedId = useStore(s => s.view)
  const active = resolveActiveView(tabs, selectedId)
  const ancestry = useSessions(s => deriveAncestry(s, sessionId), equalBreadcrumbs)
  const hasWorkingDir = useSessions(s => sessionWorkingDirectory(s.byId[sessionId]) !== undefined)
  const managed = ancestry.at(-1)?.managed === true
  const presentationOwned = useSessions(s => s.byId[sessionId]?.presentation !== undefined)

  // Primitive slices only: prevents streaming content deltas from re-rendering the header.
  const blankSession = useSession(s => s.blank && !s.running && !s.promptAttempted)
  const hasActiveTargets = useConversation(c => c.activeTargets.size > 0)
  const hideChrome = !presentationOwned && blankSession && !hasActiveTargets

  const showTabStrip = !managed && showTabs && tabs.length > 1
  const unpinned = useEntryPins(ids => ids)
  const hasEntryActions = useEntryActions(registered => registered)
  const tabRow = useRef<HTMLDivElement>(null)
  const desktopTabs = (useShellMode ?? useShellModeFallback)(s => s.desktopTabs)
  const [visibleViewLimit, setVisibleViewLimit] = useState(() => initialTabViewLimit(desktopTabs))

  const rightbarShown = (useLayoutChrome ?? useLayoutChromeFallback)(s => s.rightbarShown)
  const terminalDrawerOpen = (useLayoutChrome ?? useLayoutChromeFallback)(s => s.terminalDrawerOpen)

  // Option 2A: 252px vertical MenuSurface command palette, unmounted when closed.
  const [overflowOpen, setOverflowOpen] = useState(false)
  const overflowBtnRef = useRef<HTMLButtonElement>(null)
  const overflowMenuRef = useRef<HTMLDivElement>(null)
  const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>(undefined)

  const getMenuFocusables = (): HTMLElement[] => {
    const menu = overflowMenuRef.current
    if (menu === null) return []
    const nodes = Array.from(
      menu.querySelectorAll<HTMLElement>('button:not(:disabled), [role="menuitem"]:not([aria-disabled="true"])'),
    )
    return nodes.filter((node) => {
      const style = window.getComputedStyle(node)
      return style.display !== 'none' && style.visibility !== 'hidden'
    })
  }

  const closeOverflow = (restoreFocus = false): void => {
    setOverflowOpen(false)
    if (restoreFocus) {
      overflowBtnRef.current?.focus({ preventScroll: true })
    }
  }

  useEffect(() => {
    if (!desktopTabs || hideChrome) setOverflowOpen(false)
  }, [desktopTabs, hideChrome, sessionId])

  useLayoutEffect(() => {
    if (!overflowOpen) {
      setMenuStyle(undefined)
      return
    }
    const updatePosition = (): void => {
      const btn = overflowBtnRef.current
      if (btn === null) return
      const rect = btn.getBoundingClientRect()
      const top = Math.max(8, Math.round(rect.bottom + 6))
      const right = Math.max(8, Math.round(window.innerWidth - rect.right))
      setMenuStyle({ position: 'fixed', top, right })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    return () => { window.removeEventListener('resize', updatePosition) }
  }, [overflowOpen])

  // Move focus into the portaled command palette when opened so keyboard users
  // immediately navigate inside it rather than tabbing past the trigger button.
  useEffect(() => {
    if (!overflowOpen) return
    const focusFirst = (): void => {
      const items = getMenuFocusables()
      const target = items[0] ?? overflowMenuRef.current
      target?.focus({ preventScroll: true })
    }
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(focusFirst) : null
    if (raf === null) focusFirst()
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [overflowOpen])

  useEffect(() => {
    if (!overflowOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (overflowBtnRef.current?.contains(target)) return
      if (overflowMenuRef.current?.contains(target)) return
      if (target instanceof Element
        && target.closest('[role="menu"], [role="dialog"], [data-menu-material], [data-radix-popper-content-wrapper]') !== null) {
        return
      }
      if (document.querySelector('[role="dialog"]') !== null) return
      closeOverflow(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (document.querySelector('[role="dialog"]') !== null) return
      // Let nested portaled submenus (OpenInApp / Git / Branch) consume Escape first.
      const menus = document.querySelectorAll('[role="menu"]')
      if (menus.length > 1) return
      event.preventDefault()
      closeOverflow(true)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [overflowOpen])

  // Let layout finish before budgeting tabs. The desktop header also mounts a
  // row for its folder controls when the tab strip is absent.
  useEffect(() => {
    const row = tabRow.current
    if (row === null || hideChrome || !showTabStrip || !hasEntryActions) return
    const center = row.closest('[data-dsh-frame-region="center"]')
    const mode = desktopTabs ? 'desktop' : 'stacked'
    const updateLimit = (width: number): void => {
      if (width <= 0) return
      const next = budgetForRowWidth(width)
      if (center !== null) {
        const entry = tabRowLimits.get(center) ?? {}
        entry[mode] = next
        tabRowLimits.set(center, entry)
      }
      setVisibleViewLimit(next)
    }
    if (typeof ResizeObserver === 'undefined') {
      updateLimit(row.clientWidth)
      return
    }
    const observer = new ResizeObserver((entries) => {
      startTransition(() => {
        for (const entry of entries) {
          for (const size of entry.borderBoxSize) updateLimit(Math.round(size.inlineSize))
        }
      })
    })
    observer.observe(row, { box: 'border-box' })
    return () => { observer.disconnect() }
  }, [desktopTabs, hideChrome, showTabStrip, hasEntryActions])

  const { visibleTabs, moreTabs } = useMemo(() => {
    const preferred = [
      ...tabs.filter(tab => tab.id === FIXED_VIEW_ID),
      ...tabs.filter(tab => tab.id !== FIXED_VIEW_ID && !unpinned.includes(tab.id)),
    ]
    const visibleTabs = hasEntryActions ? preferred.slice(0, visibleViewLimit) : preferred
    const visibleIds = new Set(visibleTabs.map(tab => tab.id))
    return { visibleTabs, moreTabs: tabs.filter(tab => !visibleIds.has(tab.id)) }
  }, [tabs, unpinned, hasEntryActions, visibleViewLimit])
  const currentInMore = moreTabs.some(tab => tab.id === active?.id)
  // Wisle's native shell keeps the folder and Git controls, not this menu trigger.
  const whaleDesktop = typeof (globalThis as { shell?: { windowAction?: unknown } }).shell?.windowAction === 'function'

  if (desktopTabs) {
    const showSubagentCrumbs = ancestry.length > 1
    const singleViewPill = showTabs && !showTabStrip && !managed ? (tabs[0] ?? active) : undefined
    const rootSummary = !showSubagentCrumbs && !managed ? ancestry.at(-1) : undefined
    const inspectorLabel = rightbarShown ? t('header.hideInspector') : t('header.showInspector')
    const gitTrailingContent = !managed && hasWorkingDir && overflowOpen && renderDesktopTrailing !== undefined
      ? renderDesktopTrailing('git-actions')
      : null
    const panelTrailingContent = !managed && overflowOpen && renderDesktopTrailing !== undefined
      ? renderDesktopTrailing('session-panel')
      : null

    return (
      <header
        className={clsx(css.header, hideChrome && css.headerBlank, !showTabStrip && css.headerNoTabs)}
        aria-hidden={hideChrome || undefined}
        data-desktop-single-header="true"
      >
        <div className={css.titleRow} data-dshd-caption={hideChrome ? undefined : 'title'}>
          <div className={css.headerLeading} data-conversation-header-leading="">
            {renderSlot('conversation.session.header.leading', {})}
          </div>
          {hideChrome ? (
            <div className={css.blankCaption} data-dshd-caption="blank" />
          ) : (
            <>
              <div ref={tabRow} className={css.singleRowLeft}>
                {showSubagentCrumbs && (
                  <>
                    <nav className={css.crumbs} aria-label={t('session.hierarchy')}>
                      {ancestry.map((summary, index) => {
                        const last = index === ancestry.length - 1
                        const title = last
                          ? <span className={clsx(css.crumb, css.crumbCurrent)}>{summary.displayTitle}</span>
                          : (
                            <button type="button" className={css.crumb} onClick={() => { open(summary.id) }}>
                              {summary.displayTitle}
                            </button>
                          )
                        const lineage = last || summary.subagent
                        const hideManagedLineage = last && summary.managed
                        const lineageOwner = {
                          lineageSessionId: summary.id,
                          displayTitle: summary.displayTitle,
                          ...last ? {} : { openTitle: () => { open(summary.id) } },
                        }
                        return (
                          <span key={summary.id} className={css.crumbSeg} {...getTriggerProps({ kind: 'session', value: { sessionId: summary.id, displayTitle: summary.displayTitle } })}>
                            {index > 0 && <span className={css.crumbSep}>/</span>}
                            {hideManagedLineage
                              ? title
                              : lineage
                                ? summary.subagent
                                  ? renderSlot(
                                    'conversation.session.header.lineage',
                                    lineageOwner,
                                    { fallback: title },
                                  )
                                  : (
                                    <>
                                      {title}
                                      {renderSlot(
                                        'conversation.session.header.lineage',
                                        lineageOwner,
                                        { fallback: null },
                                      )}
                                    </>
                                  )
                                : title}
                          </span>
                        )
                      })}
                    </nav>
                    <span className={css.singleRowDivider} aria-hidden="true" />
                  </>
                )}
                {managed && !showSubagentCrumbs && (
                  <span className={clsx(css.crumb, css.crumbCurrent)}>
                    {ancestry.at(-1)?.displayTitle ?? sessionId}
                  </span>
                )}
                {rootSummary !== undefined && !rootSummary.managed && renderSlot(
                  'conversation.session.header.lineage',
                  {
                    lineageSessionId: rootSummary.id,
                    displayTitle: rootSummary.displayTitle,
                  },
                  { fallback: null },
                )}
                {showTabStrip && (
                  <div className={css.viewPills} role="tablist" data-conversation-tabs="">
                    {visibleTabs.map((viewTab) => {
                      const selected = viewTab.id === active?.id
                      return (
                        <button
                          key={viewTab.id}
                          type="button"
                          role="tab"
                          aria-selected={selected}
                          className={clsx(css.viewPill, selected && css.viewPillActive)}
                          onClick={() => { selectView(viewTab.id) }}
                        >
                          <ViewTabLabel label={viewTab.label} />
                        </button>
                      )
                    })}
                    {hasEntryActions && (
                      <ViewsMoreMenu
                        label={t('session.moreViews')}
                        current={currentInMore}
                        entries={moreTabs.map(viewTab => ({
                          id: viewTab.id, label: viewTab.label,
                          pinned: !unpinned.includes(viewTab.id), active: viewTab.id === active?.id,
                        }))}
                        onOpen={selectView}
                        onPinnedChange={setPinned}
                        renderSlot={renderSlot}
                      />
                    )}
                  </div>
                )}
                {singleViewPill !== undefined && (
                  <div className={css.viewPills} role="tablist" data-conversation-tabs="">
                    <button
                      type="button"
                      role="tab"
                      aria-selected="true"
                      className={clsx(css.viewPill, css.viewPillActive)}
                      onClick={() => { selectView(singleViewPill.id) }}
                    >
                      <ViewTabLabel label={singleViewPill.label} />
                    </button>
                  </div>
                )}
                {!managed && (
                  <div className={css.headerActions}>
                    {renderSlot('conversation.session.header.actions', {})}
                  </div>
                )}
              </div>
              <div className={css.singleRowTrailing} data-desktop-trailing-bar="" data-window-drag-controls="">
                <Tooltip label={t('header.workspaceActions')} side="bottom" delayMs={500} portal>
                  <button
                    ref={overflowBtnRef}
                    type="button"
                    className={css.desktopHeaderBtn}
                    data-desktop-header-overflow-btn="true"
                    aria-label={t('header.workspaceActions')}
                    aria-haspopup="menu"
                    aria-expanded={overflowOpen}
                    onClick={() => { setOverflowOpen(prev => !prev) }}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowDown' && !overflowOpen) {
                        event.preventDefault()
                        setOverflowOpen(true)
                      }
                    }}
                  >
                    <IconEllipsisOutlineRegular size={15} />
                  </button>
                </Tooltip>
                <Tooltip label={inspectorLabel} side="bottom" delayMs={500} portal>
                  <button
                    type="button"
                    className={css.desktopHeaderBtn}
                    data-desktop-header-rightbar-btn="true"
                    data-active={rightbarShown ? 'true' : undefined}
                    aria-label={inspectorLabel}
                    aria-pressed={rightbarShown}
                    onClick={() => {
                      closeOverflow(false)
                      toggleRightbar?.()
                    }}
                  >
                    <IconPanelRightOutline16 size={15} />
                  </button>
                </Tooltip>
              </div>
              {overflowOpen && createPortal(
                <MenuSurface
                  ref={overflowMenuRef}
                  compact
                  role="menu"
                  tabIndex={-1}
                  aria-label={t('header.workspaceActions')}
                  className={css.overflowCommandMenu}
                  data-desktop-header-overflow-menu="true"
                  data-open="true"
                  style={menuStyle}
                  onKeyDown={(event) => {
                    const menu = overflowMenuRef.current
                    if (menu === null) return
                    const target = event.target as HTMLElement | null
                    if (target !== null && target.closest('[role="menu"]') !== menu) return
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
                      const items = getMenuFocusables()
                      if (items.length === 0) return
                      event.preventDefault()
                      const currentIndex = target !== null ? items.indexOf(target) : -1
                      let nextIndex = 0
                      if (event.key === 'Home') nextIndex = 0
                      else if (event.key === 'End') nextIndex = items.length - 1
                      else if (event.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length
                      else nextIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1
                      items[nextIndex]?.focus({ preventScroll: true })
                      return
                    }
                    if (event.key === 'Tab') {
                      event.preventDefault()
                      closeOverflow(true)
                    }
                  }}
                >
                  {!managed && (
                    <div className={css.overflowGroup}>
                      <div className={css.overflowGroupLabel}>{t('header.overflow.group.external')}</div>
                      <div className={css.overflowSlotStack}>
                        {renderSlot('conversation.session.header.utilities', {})}
                        {!whaleDesktop && renderFactorySlot('contextMenu.button', {
                          target: { kind: 'sessionHeader', value: { sessionId } },
                          label: t('header.more'), className: css.headerMenuButton, size: 'sm',
                        })}
                      </div>
                    </div>
                  )}
                  {gitTrailingContent !== null && (
                    <div className={css.overflowGroup} data-desktop-overflow-group="git">
                      {!managed && <div className={css.overflowDivider} role="separator" />}
                      <div className={css.overflowGroupLabel}>{t('header.overflow.group.git')}</div>
                      <div className={css.overflowTrailingStack}>
                        {gitTrailingContent}
                      </div>
                    </div>
                  )}
                  <div className={css.overflowGroup} data-desktop-overflow-group="panels">
                    {(!managed || gitTrailingContent !== null) && <div className={css.overflowDivider} role="separator" />}
                    <div className={css.overflowGroupLabel}>{t('header.overflow.group.panels')}</div>
                    {panelTrailingContent !== null && (
                      <div className={css.overflowTrailingStack}>
                        {panelTrailingContent}
                      </div>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className={css.overflowCommandItem}
                      data-desktop-command="terminal"
                      onClick={() => {
                        closeOverflow(true)
                        toggleTerminalDrawer?.()
                      }}
                    >
                      <span className={css.overflowCommandIcon} aria-hidden="true">
                        <IconPanelBottomOutline16 size={14} />
                      </span>
                      <span className={css.overflowCommandLabel}>{t('header.overflow.terminal')}</span>
                      <span className={css.overflowCommandMeta}>
                        {terminalDrawerOpen ? t('header.overflow.stateOn') : t('header.overflow.stateOff')}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={css.overflowCommandItem}
                      data-desktop-command="inspector"
                      onClick={() => {
                        closeOverflow(true)
                        toggleRightbar?.()
                      }}
                    >
                      <span className={css.overflowCommandIcon} aria-hidden="true">
                        <IconPanelRightOutline16 size={14} />
                      </span>
                      <span className={css.overflowCommandLabel}>{t('header.overflow.inspector')}</span>
                      <span className={css.overflowCommandMeta}>
                        {rightbarShown ? t('header.overflow.stateOn') : t('header.overflow.stateOff')}
                      </span>
                    </button>
                  </div>
                </MenuSurface>,
                document.body,
              )}
            </>
          )}
          <div className={css.headerCorner} data-conversation-header-corner="">
            {renderSlot('conversation.session.header.corner', {})}
          </div>
        </div>
      </header>
    )
  }
  return (
    <header
      className={clsx(css.header, hideChrome && css.headerBlank, !showTabStrip && css.headerNoTabs)}
      aria-hidden={hideChrome || undefined}
    >
      <div className={css.titleRow} data-dshd-caption={hideChrome ? undefined : 'title'}>
        <div className={css.headerLeading} data-conversation-header-leading="">
          {renderSlot('conversation.session.header.leading', {})}
        </div>
        {hideChrome ? (
          <div className={css.blankCaption} data-dshd-caption="blank" />
        ) : (
          <>
            <div className={css.titleCluster}>
              <nav className={css.crumbs} aria-label={t('session.hierarchy')}>
                {ancestry.map((summary, index) => {
                  const last = index === ancestry.length - 1
                  // The current crumb has no navigation, so it is plain text
                  // rather than a disabled button: under a window drag region a
                  // button would subtract itself from the header's drag row
                  // (ui-web base.css) and leave the title inert for dragging too.
                  const title = last
                    ? (
                      <span className={clsx(css.crumb, css.crumbCurrent)}>
                        {summary.displayTitle}
                      </span>
                    )
                    : (
                      <button
                        type="button"
                        className={css.crumb}
                        onClick={() => { open(summary.id) }}
                      >
                        {summary.displayTitle}
                      </button>
                    )
                  const lineage = last || summary.subagent
                  const hideManagedLineage = last && summary.managed
                  const lineageOwner = {
                    lineageSessionId: summary.id,
                    displayTitle: summary.displayTitle,
                    ...last ? {} : { openTitle: () => { open(summary.id) } },
                  }
                  return (
                    <span key={summary.id} className={css.crumbSeg} {...getTriggerProps({ kind: 'session', value: { sessionId: summary.id, displayTitle: summary.displayTitle } })}>
                      {index > 0 && <span className={css.crumbSep}>/</span>}
                      {hideManagedLineage
                        ? title
                        : lineage
                          ? summary.subagent
                            ? renderSlot(
                              'conversation.session.header.lineage',
                              lineageOwner,
                              { fallback: title },
                            )
                            : (
                              <>
                                {title}
                                {renderSlot(
                                  'conversation.session.header.lineage',
                                  lineageOwner,
                                  { fallback: null },
                                )}
                              </>
                            )
                          : title}
                    </span>
                  )
                })}
                {ancestry.length === 0 && <span className={css.crumbCurrent}>{sessionId}</span>}
              </nav>
              {!managed && (
                <div className={css.headerActions}>
                  {renderSlot('conversation.session.header.actions', {})}
                </div>
              )}
            </div>
            {!managed && (
              <div className={css.headerUtilities}>
                {renderSlot('conversation.session.header.utilities', {})}
                {!whaleDesktop && renderFactorySlot('contextMenu.button', {
                  target: { kind: 'sessionHeader', value: { sessionId } },
                  label: t('header.more'), className: css.headerMenuButton, size: 'sm',
                })}
              </div>
            )}
          </>
        )}
        <div className={css.headerCorner} data-conversation-header-corner="">
          {renderSlot('conversation.session.header.corner', {})}
        </div>
      </div>
      {!hideChrome && showTabStrip && (
        // data-conversation-tabs: marks the tab strip, which the window-chrome
        // geometry and the browser coverage lane anchor on.
        <div ref={tabRow} className={css.tabs}>
          <div className={css.viewTabs} role="tablist" data-conversation-tabs="">
            {visibleTabs.map(viewTab => (
              <button
                key={viewTab.id}
                type="button"
                role="tab"
                aria-selected={viewTab.id === active?.id}
                className={clsx(css.tab, viewTab.id === active?.id && css.tabActive)}
                onClick={() => { selectView(viewTab.id) }}
              >
                <ViewTabLabel label={viewTab.label} />
              </button>
            ))}
          </div>
          {hasEntryActions && (
            <ViewsMoreMenu
              label={t('session.moreViews')}
              current={currentInMore}
              entries={moreTabs.map(viewTab => ({
                id: viewTab.id, label: viewTab.label,
                pinned: !unpinned.includes(viewTab.id), active: viewTab.id === active?.id,
              }))}
              onOpen={selectView}
              onPinnedChange={setPinned}
              renderSlot={renderSlot}
            />
          )}
        </div>
      )}
    </header>
  )
}

/**
 * Renders the active Session view inside the resident scrollport and keeps
 * the input draft mirrored while blank Hero chrome is visible.
 * @param props - Strict Session input/store, view ledger, and render shares.
 * @returns the active view area, or null while the Session remains blank.
 */
export function ConversationSession(props: ConversationSessionProps) {
  return <DefaultConversationViews {...props} />
}
