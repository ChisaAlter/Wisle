/** Strict per-session header/body content inserted into the resident conversation layout. */

import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import {
  Button, IconEllipsisOutlineMedium, Menu, MenuSurface, Tooltip, useAnchoredPosition,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { sessionTitlebarWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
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
  & { readonly sessionId: SessionId; readonly label: string; readonly current: boolean }

/** The View tab row's More launcher; its menu rows come from `conversation.session.header.views.actions`. */
function ViewsMoreMenu({ sessionId, label, current, entries, onOpen, onPinnedChange, renderSlot }: ViewsMoreMenuProps) {
  const [open, setOpen] = useState(false)
  const onDismiss = useCallback((): void => { setOpen(false) }, [])
  const toggleMenu = useCallback((): void => { setOpen(value => !value) }, [])
  useEffect(onDismiss, [sessionId, onDismiss])
  return (
    <Menu open={open} onClose={onDismiss} portal autoFocus className={css.viewsMoreAnchor} listClassName={css.viewsMoreMenu}
      anchor={(
        <Tooltip label={label} portal>
          <Button size="sm" className={clsx(css.viewsMore, current && css.viewsMoreActive)} aria-label={label} aria-haspopup="menu" aria-expanded={open}
            onClick={toggleMenu}>
            <IconEllipsisOutlineMedium size={16} />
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
    // Subagents and side conversations are not listed in the sidebar; their crumbs lead back to a listed ancestor.
    if (summary.origin !== 'subagent' && summary.origin !== 'side') break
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

type WorkspaceToolsProps = Pick<ConversationSessionHeaderProps,
  'sessionId' | 'renderDesktopTrailing' | 'renderSlot' | 'renderFactorySlot' | 't'> & {
  compact: boolean
  showGit: boolean
  showContextMenu: boolean
}

/** The expanding Git controls lead the workspace group in both layouts. */
function WorkspaceTools({ compact, showGit, showContextMenu, sessionId, renderDesktopTrailing, renderSlot, renderFactorySlot, t }: WorkspaceToolsProps) {
  const [open, setOverflowOpen] = useState(false)
  const overflowOpen = compact && open
  const inlineRef = useRef<HTMLDivElement>(null)
  const overflowBtnRef = useRef<HTMLButtonElement>(null)
  const overflowMenuRef = useRef<HTMLDivElement>(null)
  const menuStyle = useAnchoredPosition({
    open: overflowOpen, anchorRef: overflowBtnRef, panelRef: overflowMenuRef, align: 'end', gap: 6, margin: 8,
  })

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
    if (!compact) setOverflowOpen(false)
  }, [compact])

  useEffect(() => {
    setOverflowOpen(false)
  }, [sessionId])

  useLayoutEffect(() => {
    if (compact) return
    const el = inlineRef.current
    if (el === null) return
    const syncToolsState = (): void => {
      const hasInteractive = el.querySelector('button, a, [role="button"]') !== null
      if (!hasInteractive) {
        if (!el.hasAttribute('data-tools-empty')) el.setAttribute('data-tools-empty', '')
      } else if (el.hasAttribute('data-tools-empty')) {
        el.removeAttribute('data-tools-empty')
      }
      const prev = el.previousElementSibling
      if (prev !== null) {
        const isEmpty = el.childNodes.length === 0
        if (isEmpty) {
          if (!prev.hasAttribute('data-utilities-empty')) prev.setAttribute('data-utilities-empty', '')
        } else if (prev.hasAttribute('data-utilities-empty')) {
          prev.removeAttribute('data-utilities-empty')
        }
      }
    }
    syncToolsState()
    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(syncToolsState)
    observer.observe(el, { childList: true, subtree: true })
    return () => { observer.disconnect() }
  }, [compact, showGit, showContextMenu])

  useLayoutEffect(() => {
    if (!overflowOpen) return
    const menu = overflowMenuRef.current
    if (menu === null) return
    const syncOpenTarget = (): void => {
      const slot = menu.querySelector('[data-slot="conversation.session.header.utilities"]')
      if (slot === null) return
      for (let child = slot.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (child.tagName === 'SPAN') {
          const hasTarget = child.querySelector('[data-open-target]') !== null
          if (hasTarget) {
            if (!child.hasAttribute('data-has-open-target')) child.setAttribute('data-has-open-target', '')
          } else if (child.hasAttribute('data-has-open-target')) {
            child.removeAttribute('data-has-open-target')
          }
        }
      }
    }
    syncOpenTarget()
    if (typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(syncOpenTarget)
    observer.observe(menu, { childList: true, subtree: true })
    return () => { observer.disconnect() }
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
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      if (document.querySelector('[role="dialog"]') !== null) return
      // A nested Menu handles Escape in document capture, before this listener.
      if (overflowMenuRef.current?.querySelector('[aria-expanded="true"]')) return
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

  const git = showGit && (!compact || overflowOpen) ? renderDesktopTrailing?.('git-actions') : null
  const utilities = !compact || overflowOpen ? (
    <>
      {renderSlot('conversation.session.header.utilities', {})}
      {showContextMenu && renderFactorySlot('contextMenu.button', {
        target: { kind: 'sessionHeader', value: { sessionId } },
        label: t('header.more'), size: 'sm',
      })}
    </>
  ) : null
  if (!compact) {
    return <div ref={inlineRef} className={css.headerUtilities} data-workspace-tools="inline">{git}{utilities}</div>
  }
  return (
    <>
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
          <IconEllipsisOutlineMedium size={16} />
        </button>
      </Tooltip>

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
          style={menuStyle ?? undefined}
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
          <div className={css.overflowTrailingStack} data-desktop-overflow-group="git">{git}</div>
          <div className={css.overflowSlotStack}>{utilities}</div>
        </MenuSurface>,
        document.body,
      )}
    </>
  )
}

/**
 * Render the active session's title, views and workspace actions.
 * @param props - Session state, layout, navigation, renderers and localized labels.
 * @returns The classic caption and views, or a single tabbed workspace header.
 */
export function ConversationSessionHeader({
  sessionId, useSession, useSessions, useWorkspaces, useConversation, useConversationViews, useViewTabs,
  useStore, renderSlot, renderFactorySlot, open, useContextMenu, selectView, setPinned, t,
  useEntryPins, useEntryActions, useShellMode, useLayoutChrome, renderDesktopTrailing,
}: ConversationSessionHeaderProps) {
  const { getTriggerProps } = useContextMenu()
  const tabs = useConversationViews(value => value)
  const showTabs = useViewTabs(value => value)
  const selectedId = useStore(s => s.view)
  const active = resolveActiveView(tabs, selectedId)
  const ancestry = useSessions(s => deriveAncestry(s, sessionId), equalBreadcrumbs)
  const cwd = useSessions(s => sessionTitlebarWorkingDirectory(s.byId[sessionId], s.byId))
  const scratch = useWorkspaces(s => s.scratchCwd)
  const hasWorkingDir = cwd !== undefined && cwd !== scratch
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

  // Re-evaluate the frame-owned controls when a shortcut changes either panel.
  const chrome = (useLayoutChrome ?? useLayoutChromeFallback)(s => s)
  const titleRow = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  useEffect(() => {
    const row = titleRow.current
    if (!row || typeof ResizeObserver === 'undefined') return
    // Measure the row, never the animated Git labels. Classic reserves its panel buttons outside the row.
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setCompact(entry.contentRect.width < (desktopTabs ? 560 : 440))
    })
    observer.observe(row)
    return () => { observer.disconnect() }
  }, [desktopTabs])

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

  const desktop = desktopTabs || document.documentElement.hasAttribute('data-windows-titlebar')
    || ['win32', 'darwin', 'linux'].includes(document.documentElement.dataset.platform ?? '')
  const headerRef = useRef<HTMLElement>(null)
  const hasTabs = !desktopTabs && !hideChrome && showTabStrip
  useLayoutEffect(() => {
    const outer = headerRef.current?.parentElement?.closest<HTMLElement>('[data-dsh-header]')
    if (outer === null || outer === undefined) return
    if (hasTabs) {
      if (!outer.hasAttribute('data-has-tabs')) outer.setAttribute('data-has-tabs', '')
    } else if (outer.hasAttribute('data-has-tabs')) {
      outer.removeAttribute('data-has-tabs')
    }
    return () => {
      outer.removeAttribute('data-has-tabs')
    }
  }, [hasTabs])
  // Keep WorkspaceTools mounted across blank/non-blank flips in desktop single-row
  // mode (hidden via parent .singleRowTrailing[hidden]) so switching to/from a
  // blank session avoids tearing down and rebuilding 50+ header nodes.
  const workspaceTools = !managed && (desktopTabs || !hideChrome) && (
    <WorkspaceTools
      compact={!hideChrome && desktop && hasWorkingDir && compact}
      showGit={desktop && hasWorkingDir}
      sessionId={sessionId}
      renderDesktopTrailing={renderDesktopTrailing}
      renderSlot={renderSlot}
      renderFactorySlot={renderFactorySlot}
      showContextMenu={!whaleDesktop && !desktopTabs}
      t={t}
    />
  )

  if (desktopTabs) {
    const showSubagentCrumbs = ancestry.length > 1
    const singleViewPill = showTabs && !showTabStrip && !managed ? (tabs[0] ?? active) : undefined
    const rootSummary = !showSubagentCrumbs && !managed ? ancestry.at(-1) : undefined
    return (
      <header
        ref={headerRef}
        className={clsx(css.header, hideChrome && css.headerBlank, !showTabStrip && css.headerNoTabs)}
        aria-hidden={hideChrome || undefined}
        data-desktop-single-header="true"
      >
        <div ref={titleRow} className={css.titleRow} data-dshd-caption={hideChrome ? undefined : 'title'}>
          <div className={css.headerLeading} data-conversation-header-leading="">
            {renderSlot('conversation.session.header.leading', {})}
          </div>
          {hideChrome && <div className={css.blankCaption} data-dshd-caption="blank" />}
          <div ref={tabRow} className={css.singleRowLeft} hidden={hideChrome}>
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
                    sessionId={sessionId}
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
          <div className={css.singleRowTrailing} hidden={hideChrome} data-desktop-trailing-bar="" data-window-drag-controls=""
            data-rightbar-shown={chrome.rightbarShown || undefined} data-terminal-open={chrome.terminalDrawerOpen || undefined}>
            {renderSlot('conversation.session.header.corner', {})}
            {workspaceTools}
            {!hideChrome && !managed && renderDesktopTrailing?.('session-panel')}
            {!hideChrome && renderDesktopTrailing?.('panel-toggles')}
          </div>
        </div>
      </header>
    )
  }
  return (
    <header
      ref={headerRef}
      className={clsx(css.header, hideChrome && css.headerBlank, !showTabStrip && css.headerNoTabs)}
      data-has-tabs={hasTabs ? '' : undefined}
      aria-hidden={hideChrome || undefined}
    >
      <div ref={titleRow} className={css.titleRow} data-dshd-caption={hideChrome ? undefined : 'title'}>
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
            {workspaceTools}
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
              sessionId={sessionId}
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
