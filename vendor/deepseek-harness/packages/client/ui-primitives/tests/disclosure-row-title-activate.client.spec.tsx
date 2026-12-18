// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { DisclosureRow } from '../src/client/DisclosureRow.tsx'

afterEach(cleanup)

describe('DisclosureRow onTitleActivate', () => {
  it('renders a native button for the title when onTitleActivate is set and expandOnRowClick is false', () => {
    const onToggle = vi.fn()
    const onTitleActivate = vi.fn()
    render(
      <DisclosureRow
        icon={<span data-testid="icon" />}
        title="src/index.ts"
        open={false}
        expandable
        onToggle={onToggle}
        onTitleActivate={onTitleActivate}
      />,
    )

    const toggleButton = screen.getByRole('button', { expanded: false })
    const titleButton = screen.getByText('src/index.ts').closest('button')
    expect(titleButton).not.toBeNull()
    expect(titleButton?.type).toBe('button')
    expect(titleButton).not.toBe(toggleButton)

    fireEvent.click(titleButton!)
    expect(onTitleActivate).toHaveBeenCalledTimes(1)
    expect(onToggle).not.toHaveBeenCalled()

    fireEvent.click(toggleButton)
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onTitleActivate).toHaveBeenCalledTimes(1)
  })

  it('keeps identical non-button title DOM when onTitleActivate is omitted', () => {
    render(
      <DisclosureRow
        icon={<span data-testid="icon" />}
        title="Plain row"
        open={false}
        expandable
        onToggle={vi.fn()}
      />,
    )
    expect(screen.getByText('Plain row').closest('button')).toBeNull()
  })

  it('keeps non-button title DOM when expandOnRowClick is true', () => {
    const onToggle = vi.fn()
    const onTitleActivate = vi.fn()
    render(
      <DisclosureRow
        icon={<span data-testid="icon" />}
        title="Expandable row"
        open={false}
        expandable
        expandOnRowClick
        onToggle={onToggle}
        onTitleActivate={onTitleActivate}
      />,
    )
    expect(screen.getByText('Expandable row').closest('button')).toBeNull()
  })

  it('styles .titleButton:focus-visible in DisclosureRow.module.css', () => {
    const css = readFileSync(
      join(process.cwd(), 'packages/client/ui-primitives/src/client/DisclosureRow.module.css'),
      'utf8',
    )
    expect(css).toMatch(/\.titleButton:focus-visible\s*\{[^}]*outline:/s)
  })
})
