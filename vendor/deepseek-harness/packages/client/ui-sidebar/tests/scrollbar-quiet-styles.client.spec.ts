/**
 * The quiet-column rule as CSS text: SidebarRoot toggles `.quietBars` on pointer
 * leave and smoothly fades leaf scrollbars via the non-inherited `--dsh-scrollbar-vis`
 * channel (scrollbar.css), keeping zero subtree RecalcStyle tax and zero gutter reflow.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/SidebarRoot.module.css', import.meta.url)), 'utf8')
/** Declarations only: the sheet's prose names the properties it explains. */
const declarationText = css.replace(/\/\*[\s\S]*?\*\//g, ' ')

function ruleDeclarations(pattern: RegExp): string[] {
  const match = pattern.exec(declarationText)
  expect(match, String(pattern)).not.toBeNull()
  return (match![1] ?? '').split(';').map(part => part.trim()).filter(Boolean)
}

describe('SidebarRoot.module.css quiet column', () => {
  it('drives leaf scroll container visibility through the non-inherited --dsh-scrollbar-vis channel', () => {
    const active = ruleDeclarations(/\.root\s+\.scrollArea,\s*\.root\s+:global\(\[data-sidebar-list-area\]\)\s*\{([^{}]*)\}/)
    expect(active).toContain('--dsh-scrollbar-vis: 100%')
    expect(active.find(part => part.startsWith('transition:'))?.replace(/\s+/g, ' '))
      .toBe('transition: --dsh-scrollbar-vis var(--ds-duration-instant, 80ms) linear 0s')

    const quiet = ruleDeclarations(/\.root\.quietBars\s+\.scrollArea,\s*\.root\.quietBars\s+:global\(\[data-sidebar-list-area\]\)\s*\{([^{}]*)\}/)
    expect(quiet).toContain('--dsh-scrollbar-vis: 0%')
    expect(quiet.find(part => part.startsWith('transition:'))?.replace(/\s+/g, ' '))
      .toBe('transition: --dsh-scrollbar-vis 220ms linear 500ms')

    // Never transitions inherited `--dsh-scrollbar-thumb*` custom properties.
    expect(declarationText).not.toMatch(/transition:[^;]*--dsh-scrollbar-thumb/)
  })

  it('keeps the delay and drops the fade under reduced motion', () => {
    const reduced = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*)\}\s*$/.exec(declarationText)
    expect(reduced?.[1]).toMatch(
      /\.root\s+\.scrollArea,\s*\.root\s+:global\(\[data-sidebar-list-area\]\),\s*\.root\.quietBars\s+\.scrollArea,\s*\.root\.quietBars\s+:global\(\[data-sidebar-list-area\]\)\s*\{\s*transition-duration:\s*0s;\s*\}/,
    )
  })

  it('leaves the gutter reservation to the scrolling region', () => {
    // Hiding the thumb must not move a row: the reservation lives on the list
    // (ui-workspace), so the column states visibility only.
    expect(declarationText).not.toMatch(/scrollbar-gutter/)
  })

  it('matches desktopTopbar SSOT height in the classic top strip so layout switches do not shift sidebar content', () => {
    const strip = ruleDeclarations(/\.logoRow\[data-dsh-sidebar-top-strip='true'\],\s*\.topStrip\[data-dsh-sidebar-top-strip='true'\]\s*\{([^{}]*)\}/)
    expect(strip).toContain('height: var(--dsh-desktop-topbar-height, 40px)')
    expect(strip).toContain('min-height: var(--dsh-desktop-topbar-height, 40px)')
    expect(strip).toContain('padding: 0 0 0 2px')
    expect(strip).toContain('justify-content: flex-end')
  })
})
