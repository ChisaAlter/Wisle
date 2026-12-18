// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DEFAULT_RESIZE_PAGE_STEP, DEFAULT_RESIZE_STEP, ResizeSeparator } from '../src/client/ResizeSeparator.tsx'

afterEach(cleanup)

describe('ResizeSeparator', () => {
  it('exposes separator semantics, range attributes, and keyboard focusability', () => {
    render(
      <ResizeSeparator
        orientation="horizontal"
        label="Resize terminal drawer"
        value={280}
        min={180}
        max={600}
        onChange={vi.fn()}
      />,
    )
    const separator = screen.getByRole('separator', { name: 'Resize terminal drawer' })
    expect(separator.tabIndex).toBe(0)
    expect(separator.getAttribute('aria-orientation')).toBe('horizontal')
    expect(separator.getAttribute('aria-valuemin')).toBe('180')
    expect(separator.getAttribute('aria-valuemax')).toBe('600')
    expect(separator.getAttribute('aria-valuenow')).toBe('280')
  })

  it('steps with Arrow, Page, Home, and End keys and clamps within bounds', () => {
    const onChange = vi.fn()
    render(
      <ResizeSeparator
        orientation="horizontal"
        label="Resize drawer"
        value={280}
        min={180}
        max={600}
        onChange={onChange}
      />,
    )
    const separator = screen.getByRole('separator', { name: 'Resize drawer' })

    fireEvent.keyDown(separator, { key: 'ArrowUp' })
    expect(onChange).toHaveBeenLastCalledWith(280 + DEFAULT_RESIZE_STEP)

    fireEvent.keyDown(separator, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith(280 + DEFAULT_RESIZE_STEP)

    fireEvent.keyDown(separator, { key: 'ArrowDown' })
    expect(onChange).toHaveBeenLastCalledWith(280 - DEFAULT_RESIZE_STEP)

    fireEvent.keyDown(separator, { key: 'ArrowLeft' })
    expect(onChange).toHaveBeenLastCalledWith(280 - DEFAULT_RESIZE_STEP)

    fireEvent.keyDown(separator, { key: 'PageUp' })
    expect(onChange).toHaveBeenLastCalledWith(280 + DEFAULT_RESIZE_PAGE_STEP)

    fireEvent.keyDown(separator, { key: 'PageDown' })
    expect(onChange).toHaveBeenLastCalledWith(280 - DEFAULT_RESIZE_PAGE_STEP)

    fireEvent.keyDown(separator, { key: 'Home' })
    expect(onChange).toHaveBeenLastCalledWith(180)

    fireEvent.keyDown(separator, { key: 'End' })
    expect(onChange).toHaveBeenLastCalledWith(600)
  })

  it('supports inverted direction and ignores modified key chords', () => {
    const onChange = vi.fn()
    render(
      <ResizeSeparator
        orientation="vertical"
        label="Resize sidebar"
        value={240}
        min={180}
        max={300}
        step={20}
        pageStep={100}
        invert
        onChange={onChange}
      />,
    )
    const separator = screen.getByRole('separator', { name: 'Resize sidebar' })

    fireEvent.keyDown(separator, { key: 'ArrowLeft' })
    expect(onChange).toHaveBeenLastCalledWith(260)

    fireEvent.keyDown(separator, { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith(220)

    fireEvent.keyDown(separator, { key: 'PageDown' })
    expect(onChange).toHaveBeenLastCalledWith(300)

    onChange.mockClear()
    fireEvent.keyDown(separator, { key: 'ArrowLeft', ctrlKey: true })
    fireEvent.keyDown(separator, { key: 'ArrowUp', metaKey: true })
    fireEvent.keyDown(separator, { key: 'ArrowDown', altKey: true })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('defines a visible :focus-visible outline in ResizeSeparator.module.css', () => {
    const css = readFileSync(
      join(process.cwd(), 'packages/client/ui-primitives/src/client/ResizeSeparator.module.css'),
      'utf8',
    )
    expect(css).toMatch(/\.separator:focus-visible\s*\{[^}]*outline:/s)
  })
})
