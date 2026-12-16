/** Conversation navigation spacing: identity and tools share the first row; view tabs sit below it. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/skeleton/ConversationRoot.module.css', import.meta.url), 'utf8')
const heroCss = readFileSync(new URL('../src/client/skeleton/HeroShell.module.css', import.meta.url), 'utf8')
const headerTsx = readFileSync(new URL('../src/client/skeleton/ConversationHeader.tsx', import.meta.url), 'utf8')

describe('conversation header geometry', () => {
  it('sizes the view row from the 16px tab line and its 11px bar inset', () => {
    expect(css.match(/\.viewTabs\s*\{([^}]*)\}/)?.[1]).toContain('min-height: 27px')
    expect(css.match(/\.tab\s*\{([^}]*)\}/)?.[1]).toContain('min-height: 27px')
    expect(css.match(/\.tab\s*\{([^}]*)\}/)?.[1]).toContain('padding: 0 0 11px')
  })

  it('keeps 36px between view labels and 16px/20px around the More launcher', () => {
    expect(css.match(/\.viewTabs\s*\{([^}]*)\}/)?.[1]).toContain('gap: 36px')
    expect(css.match(/\.tabs\s*\{([^}]*)\}/)?.[1]).toContain('gap: 16px 20px')
  })

  it('unifies desktop L1 controls on the 30px frameless geometry and avoids double-row window drag in desktopTabs', () => {
    expect(css.match(/\.desktopHeaderBtn\s*\{([^}]*)\}/)?.[1]).toContain('width: 30px')
    expect(css.match(/\.desktopHeaderBtn\s*\{([^}]*)\}/)?.[1]).toContain('height: 30px')
    expect(css.match(/\.viewPill\s*\{([^}]*)\}/)?.[1]).toContain('height: 30px')
    expect(headerTsx).toContain("data-window-drag={desktopTabs ? undefined : ''}")
  })

  it('uses restrained single-border focus feedback on .modalInput without a 3.5px outer glow ring', () => {
    const modalFocusRule = heroCss.match(/\.modalInput:focus\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(modalFocusRule).toContain('border-color:')
    expect(modalFocusRule).not.toMatch(/0 0 0 (?:1|3|3\.5)px/)
  })
})
