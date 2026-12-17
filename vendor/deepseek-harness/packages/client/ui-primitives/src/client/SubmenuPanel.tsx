/** Portaled child menu presentation; interaction state belongs to useMenuSubmenu. */
import { useLayoutEffect, useRef } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { menuHoverAllowed, useMenuSubmenu, type MenuSubmenu, type SubmenuChildHandle } from './useMenuSubmenu.ts'
import { menuIconColumns, MenuRow, renderMenuDecoration } from './MenuRow.tsx'
import { IconChevronLeftOutlineRegular } from './icons/index.tsx'
import { MenuSurface, type MenuSurfaceProps } from './MenuSurface.tsx'
import css from './Menu.module.css'

/** Name the parent card anchor, step z-index by nesting depth, and hide until layout is known. */
function anchors(submenu: MenuSubmenu, hidden: boolean, depth: number): CSSProperties & Record<`--dsh-submenu-${string}`, string> {
  return {
    '--dsh-submenu-parent': submenu.parentAnchor,
    zIndex: 1101 + depth,
    ...hidden ? { visibility: 'hidden' } : {},
  }
}

/** Render one child list (and recursively any nested child lists) with a non-selecting back row in single-page placement.
 * @param props - active entry, submenu operations, nesting depth, and shared row presentation options.
 * @returns a body portal (plus any open nested child portal) that preserves child DOM identity across placement changes.
 */
export function SubmenuPanel({
  entry, submenu, depth = 1, compact, dense, contextual, material = 'translucent',
  backLabel, submenuBackLabel, onSelect, onClose, afterSelection, refocusAnchor,
}: {
  entry: NonNullable<MenuSubmenu['entry']>
  submenu: MenuSubmenu
  depth?: number
  compact: boolean
  dense: boolean
  contextual: boolean
  material: MenuSurfaceProps['material']
  backLabel: ReactNode
  submenuBackLabel?: string | undefined
  onSelect: ((id: string) => void) | undefined
  onClose: () => void
  afterSelection: () => void
  refocusAnchor: () => void
}) {
  const emptySearchRowsRef = useRef<HTMLDivElement>(null)
  const nested = useMenuSubmenu({
    open: !submenu.hidden,
    items: entry.submenu,
    footer: undefined,
    listRef: submenu.panelRef,
    searchRowsRef: emptySearchRowsRef,
    refocusAnchor,
    onCancelParentClose: submenu.cancelClose,
    onLeaveParent: submenu.leavePanel,
  })
  const nestedRef = useRef(nested)
  nestedRef.current = nested
  const handleRef = useRef<SubmenuChildHandle | null>(null)
  if (handleRef.current === null) {
    handleRef.current = {
      contains: node => nestedRef.current.contains(node),
      activeList: focused => nestedRef.current.activeList(focused),
      returnToParent: () => nestedRef.current.returnToParent(),
      hasPageDescendant: () => nestedRef.current.hasPageDescendant(),
    }
  }
  submenu.childHandle.current = handleRef.current
  useLayoutEffect(() => {
    const handle = handleRef.current
    submenu.childHandle.current = handle
    return () => {
      if (submenu.childHandle.current === handle) {
        submenu.childHandle.current = null
      }
    }
  }, [submenu.childHandle])

  const columns = menuIconColumns(entry.submenu, contextual)
  const roleActive = !nested.page
  return <>
    {createPortal(<MenuSurface ref={submenu.panelRef} compact={compact} material={material}
      className={clsx(css.submenu, css.scrollable, dense && css.denseList, compact && css.compactList, nested.page && css.parentPage)}
      style={anchors(submenu, submenu.hidden, depth)}
      data-submenu-layout={submenu.measured ? submenu.page ? 'page' : 'side' : undefined}
      data-submenu-depth={depth}
      data-contextual={contextual ? '' : undefined}
      role={roleActive ? 'menu' : undefined}
      {...(nested.page ? { inert: true, 'aria-hidden': true } : {})}
      onPointerEnter={submenu.cancelClose}
      onPointerLeave={(event) => { if (menuHoverAllowed(event)) submenu.leavePanel() }}
      onPointerOver={(event) => { if (menuHoverAllowed(event)) nested.collapseFrom(event) }}
      onFocus={nested.collapseFrom}
      onContextMenu={contextual ? (event) => { event.preventDefault(); event.stopPropagation(); onClose() } : undefined}
      onClick={(event) => {
        event.stopPropagation()
        const row = event.target instanceof Element ? event.target.closest('button[role="menuitem"]') : null
        if (row !== null && row.getAttribute('aria-haspopup') !== 'menu' && row.getAttribute('aria-disabled') !== 'true' && !row.hasAttribute('data-menu-back')) {
          afterSelection()
        }
      }}>
      {nested.entry !== undefined && <span aria-hidden="true" className={css.submenuAnchor} style={{ anchorName: nested.parentAnchor }} />}
      {submenu.page && <>
        <MenuRow data-menu-back="" icon={<IconChevronLeftOutlineRegular className={css.check} />}
          onClick={submenu.returnToParent}>{backLabel}</MenuRow>
        <div className={css.separator} role="separator" />
      </>}
      <div className={css.viewport} role="presentation">
        {entry.submenu.map((sub) => {
          if ('type' in sub) return renderMenuDecoration(sub)
          const hasSub = sub.submenu !== undefined && sub.submenu.length > 0
          return <MenuRow key={sub.id} icon={sub.icon} reserveIcon={columns.has(sub)} disabled={sub.disabled} disabledReason={sub.hint}
            danger={sub.danger} shortcut={sub.shortcut}
            aria-haspopup={hasSub ? 'menu' : undefined}
            aria-expanded={hasSub ? nested.entry?.id === sub.id && !nested.hidden : undefined}
            wrapperProps={hasSub ? {
              onPointerEnter: (event) => {
                if (!menuHoverAllowed(event) || sub.disabled) return
                const trigger = event.currentTarget.querySelector<HTMLButtonElement>('button')
                if (trigger !== null) nested.openChild(sub.id, trigger)
              },
              onPointerLeave: (event) => { if (menuHoverAllowed(event)) nested.leave() },
            } : undefined}
            onFocus={hasSub ? (event) => { nested.focusParent(sub.id, event.currentTarget) } : undefined}
            onClick={(event) => {
              if (hasSub) nested.openChild(sub.id, event.currentTarget, true)
              else if (!sub.disabled) onSelect?.(sub.id)
            }}>{sub.label}</MenuRow>
        })}
      </div>
    </MenuSurface>, document.body)}
    {!submenu.hidden && nested.entry !== undefined && <SubmenuPanel
      material={material}
      key={nested.entry.id}
      depth={depth + 1}
      entry={nested.entry}
      submenu={nested}
      compact={compact}
      dense={dense}
      contextual={contextual}
      backLabel={submenuBackLabel ?? nested.entry.label}
      submenuBackLabel={submenuBackLabel}
      onSelect={onSelect}
      onClose={onClose}
      afterSelection={afterSelection}
      refocusAnchor={refocusAnchor}
    />}
  </>
}
