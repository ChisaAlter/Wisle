// @vitest-environment jsdom
/**
 * A menu keeps its DOM through the exit recipe (usePresence). That retained
 * frame must be fully deactivated on the LOGICAL close — out of the a11y tree,
 * no tab stop, no keyboard activation — while the documented entrance (whose
 * first frame already reads `data-state="closed"`) stays reachable.
 */
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Menu } from '../src/client/Menu.tsx'
import { PRESENCE_EXIT_MS } from '../src/client/usePresence.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const items = [
  { id: 'a', label: 'Alpha' },
  { id: 'b', label: 'Beta' },
]

function Harness({ onClose, onSelect }: { onClose: () => void; onSelect: (id: string) => void }) {
  const [open, setOpen] = useState(true)
  return (
    <Menu
      open={open}
      anchor={<button type="button">trigger</button>}
      items={items}
      onSelect={onSelect}
      onClose={() => { setOpen(false); onClose() }}
    />
  )
}

describe('Menu retained exit frame', () => {
  it('deactivates the logical close while the entrance frame stays interactive', () => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const onSelect = vi.fn()
    const view = render(<Harness onClose={onClose} onSelect={onSelect} />)
    const menu = screen.getByRole('menu')
    // Entrance: the first frames read `data-state="closed"` yet the menu is
    // logically open, so it must stay reachable — inert is gated on `open`.
    expect(menu.getAttribute('data-state')).toBe('closed')
    expect(menu.hasAttribute('inert')).toBe(false)
    const alpha = screen.getByRole('menuitem', { name: 'Alpha' })
    expect(alpha.hasAttribute('inert')).toBe(false)

    // A row holds the keyboard, then the owner closes (selection/Escape/external).
    alpha.focus()
    expect(document.activeElement).toBe(alpha)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    // aria-hidden + inert take it out of the a11y tree, so query the DOM.
    const retired = document.querySelector<HTMLElement>('[role="menu"]')
    expect(retired).not.toBeNull()
    if (retired === null) throw new Error('Expected the retained menu')
    expect(retired.isConnected).toBe(true)
    expect(retired.getAttribute('data-state')).toBe('closed')
    expect(retired.getAttribute('aria-hidden')).toBe('true')
    expect(retired.hasAttribute('inert')).toBe(true)
    // Retired rows leave the a11y tree with the surface's aria-hidden.
    expect(screen.queryByRole('menuitem')).toBeNull()

    // A keyboard still parked on a retired row cannot activate or navigate it.
    const retiredAlpha = view.container.querySelector('[role="menu"] button') as HTMLButtonElement
    fireEvent.keyDown(retiredAlpha, { key: 'Enter' })
    fireEvent.keyDown(retiredAlpha, { key: ' ' })
    fireEvent.keyDown(retiredAlpha, { key: 'Tab' })
    fireEvent.keyDown(retiredAlpha, { key: 'ArrowDown' })
    fireEvent.click(retiredAlpha)
    expect(onSelect).not.toHaveBeenCalled()

    act(() => { vi.advanceTimersByTime(PRESENCE_EXIT_MS) })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('keeps the post-selection refocus when a row activation closes the menu', async () => {
    const onSelect = vi.fn()
    function Selecting() {
      const [open, setOpen] = useState(true)
      return (
        <Menu
          open={open}
          autoFocus
          anchor={<button type="button">trigger</button>}
          items={items}
          onSelect={(id) => { onSelect(id); setOpen(false) }}
          onClose={() => { setOpen(false) }}
        />
      )
    }
    render(<Selecting />)
    const trigger = screen.getByRole('button', { name: 'trigger' })
    const alpha = screen.getByRole('menuitem', { name: 'Alpha' })
    expect(document.activeElement).toBe(alpha)
    fireEvent.click(alpha)
    expect(onSelect).toHaveBeenCalledWith('a')
    await act(async () => { await Promise.resolve() })
    expect(document.activeElement).toBe(trigger)
  })

  it('keeps an external anchor bound through exit presence without churning anchor-name on rerenders', () => {
    vi.useFakeTimers()
    function ExternalAnchorHarness({ tick }: { tick: number }) {
      const [open, setOpen] = useState(true)
      const anchorRef = useRef<HTMLButtonElement>(null)
      return (
        <>
          <button ref={anchorRef} type="button" data-tick={tick} onClick={() => { setOpen(v => !v) }}>
            Workspace
          </button>
          <Menu
            open={open}
            portal
            anchor={null}
            anchorRef={anchorRef}
            items={items}
            onClose={() => { setOpen(false) }}
          />
        </>
      )
    }

    const view = render(<ExternalAnchorHarness tick={0} />)
    const trigger = screen.getByRole('button', { name: 'Workspace' })
    const initialAnchor = trigger.style.getPropertyValue('anchor-name')
    expect(initialAnchor).toMatch(/^--dsh-menu-trigger-/)

    const menu = document.querySelector<HTMLElement>('[data-menu-material]')
    expect(menu).not.toBeNull()
    expect(menu?.style.positionAnchor).toBe(initialAnchor)

    // Unrelated rerenders while open must not strip and re-apply anchor-name.
    const setPropertySpy = vi.spyOn(trigger.style, 'setProperty')
    view.rerender(<ExternalAnchorHarness tick={1} />)
    view.rerender(<ExternalAnchorHarness tick={2} />)
    expect(setPropertySpy).not.toHaveBeenCalledWith('anchor-name', expect.anything(), expect.anything())
    expect(setPropertySpy).not.toHaveBeenCalledWith('anchor-name', expect.anything())
    setPropertySpy.mockRestore()

    // Logical close keeps both the retained menu and its CSS anchor alive until PRESENCE_EXIT_MS.
    fireEvent.click(trigger)
    expect(screen.queryByRole('menu')).toBeNull()
    const retiring = document.querySelector<HTMLElement>('[data-menu-material]')
    expect(retiring).not.toBeNull()
    expect(retiring?.getAttribute('data-state')).toBe('closed')
    expect(trigger.style.getPropertyValue('anchor-name')).toBe(initialAnchor)

    act(() => { vi.advanceTimersByTime(PRESENCE_EXIT_MS) })
    expect(document.querySelector('[data-menu-material]')).toBeNull()
    expect(trigger.style.getPropertyValue('anchor-name')).toBe('')
  })

  it('retains the measured getAnchorRect position during exit presence instead of snapping hidden', () => {
    vi.useFakeTimers()
    const anchorRect = new DOMRect(120, 80, 140, 28)
    function RectAnchorHarness() {
      const [open, setOpen] = useState(true)
      return (
        <Menu
          open={open}
          portal
          getAnchorRect={() => anchorRect}
          anchor={<button type="button" onClick={() => { setOpen(v => !v) }}>RectTrigger</button>}
          items={items}
          onClose={() => { setOpen(false) }}
        />
      )
    }

    render(<RectAnchorHarness />)
    const menu = document.querySelector<HTMLElement>('[data-menu-material]')
    expect(menu).not.toBeNull()
    expect(menu?.style.visibility).not.toBe('hidden')
    const openTop = menu?.style.top
    const openLeft = menu?.style.left
    expect(openTop).toBeTruthy()
    expect(openLeft).toBeTruthy()

    // Logical close keeps the last measured position until PRESENCE_EXIT_MS unmounts it.
    fireEvent.click(screen.getByRole('button', { name: 'RectTrigger' }))
    const retiring = document.querySelector<HTMLElement>('[data-menu-material]')
    expect(retiring).not.toBeNull()
    expect(retiring?.getAttribute('data-state')).toBe('closed')
    expect(retiring?.style.visibility).not.toBe('hidden')
    expect(retiring?.style.top).toBe(openTop)
    expect(retiring?.style.left).toBe(openLeft)

    act(() => { vi.advanceTimersByTime(PRESENCE_EXIT_MS) })
    expect(document.querySelector('[data-menu-material]')).toBeNull()
  })

  it('blurs a focused control inside the retiring menu when controlled open becomes false', () => {
    vi.useFakeTimers()
    function SearchMenuHarness() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button type="button" onClick={() => { setOpen(v => !v) }}>Toggle</button>
          <Menu
            open={open}
            anchor={null}
            anchorRef={{ current: document.body }}
            items={items}
            search={{ value: '', onChange: () => {}, label: 'Filter' }}
            onClose={() => { setOpen(false) }}
          />
        </>
      )
    }

    render(<SearchMenuHarness />)
    const search = screen.getByRole('searchbox', { name: 'Filter' })
    expect(document.activeElement).toBe(search)

    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }))
    expect(document.activeElement).not.toBe(search)

    act(() => { vi.advanceTimersByTime(PRESENCE_EXIT_MS) })
    expect(document.querySelector('[data-menu-material]')).toBeNull()
  })
})
