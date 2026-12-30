/** Conversation navigation spacing: identity and tools share the first row; view tabs sit below it. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/skeleton/ConversationRoot.module.css', import.meta.url), 'utf8')
const heroCss = readFileSync(new URL('../src/client/skeleton/HeroShell.module.css', import.meta.url), 'utf8')
const inputBarCss = readFileSync(new URL('../src/client/skeleton/InputBar.module.css', import.meta.url), 'utf8')
const headerTsx = readFileSync(new URL('../src/client/skeleton/ConversationHeader.tsx', import.meta.url), 'utf8')
const emptyHeroTsx = readFileSync(new URL('../src/client/skeleton/EmptyHero.tsx', import.meta.url), 'utf8')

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
    expect(css.match(/\.header\[data-desktop-single-header='true'\]\s+\.titleRow\s*\{([^}]*)\}/)?.[1]).toContain('height: 100%')
    expect(heroCss.match(/\.previewBadge\s*\{([^}]*)\}/)?.[1]).toContain('padding: 0 7px;')
    expect(headerTsx).toContain("data-window-drag={desktopTabs ? undefined : ''}")
  })

  it('keeps hero workspace selector free of press-scale jumps, resting pill fills, and decorative chevron while preserving vertical symmetry', () => {
    const headlineRule = heroCss.match(/(?:^|\n)\.headline\s*\{([^}]*)\}/)?.[1] ?? ''
    const previewBadgeRule = heroCss.match(/(?:^|\n)\.previewBadge\s*\{([^}]*)\}/)?.[1] ?? ''
    const workspaceRule = heroCss.match(/(?:^|\n)\.workspace\s*\{([^}]*)\}/)?.[1] ?? ''
    const workspaceActiveRule = heroCss.match(/(?:^|\n)\.workspace:active:not\(:disabled\)\s*\{([^}]*)\}/)?.[1] ?? ''
    const heroOptionsBtnRule = css.match(/\.heroOptions\s+:global\(button\)\s*\{([^}]*)\}/)?.[1] ?? ''

    expect(headlineRule).toContain('font-weight: 500;')
    expect(previewBadgeRule).toContain('border: 0.5px solid var(--dsw-alias-interactive-bg-hover);')
    expect(previewBadgeRule).not.toContain('26%')

    expect(workspaceRule).toContain('min-height: 28px;')
    expect(workspaceRule).toContain('padding: 0 10px;')
    expect(workspaceRule).toContain('line-height: 20px;')
    expect(workspaceRule).toContain('align-items: center;')
    expect(workspaceRule).toContain('background: transparent;')
    expect(workspaceRule).toContain('box-shadow: none;')
    expect(workspaceRule).not.toContain('--dsh-hero-chip-')
    expect(workspaceRule).not.toMatch(/\btransform\b/)

    expect(heroOptionsBtnRule).toContain('background: transparent;')
    expect(heroOptionsBtnRule).toContain('box-shadow: none;')
    expect(heroOptionsBtnRule).not.toContain('--dsh-hero-chip-')

    expect(workspaceActiveRule).not.toMatch(/\btransform\b/)
    expect(workspaceActiveRule).not.toContain('scale(')

    expect(heroCss).not.toMatch(/(?:^|\n)\.chevron\s*\{/)
    expect(emptyHeroTsx).not.toContain('IconChevronDownOutlineRegular')
  })

  it('uses restrained single-border focus feedback on .modalInput without a 3.5px outer glow ring', () => {
    const modalFocusRule = heroCss.match(/\.modalInput:focus\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(modalFocusRule).toContain('border-color:')
    expect(modalFocusRule).not.toMatch(/0 0 0 (?:1|3|3\.5)px/)
  })

  it('keeps header overflow triggers, view pills, and composer command trigger free of click-jumps', () => {
    const [ordinaryRoot = ''] = css.split('@media (prefers-reduced-motion: reduce)')
    const [ordinaryInput = ''] = inputBarCss.split('@media (prefers-reduced-motion: reduce)')

    const overflowActive = ordinaryRoot.match(/\.desktopHeaderBtn\[aria-haspopup\]:active\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(overflowActive).toContain('transform: none;')

    const viewPillRule = ordinaryRoot.match(/(?:^|\n)\.viewPill\s*\{([^}]*)\}/)?.[1] ?? ''
    const viewPillActiveRule = ordinaryRoot.match(/(?:^|\n)\.viewPill:active\s*\{([^}]*)\}/)?.[1] ?? ''
    const viewPillSelectedRule = ordinaryRoot.match(/(?:^|\n)\.viewPillActive\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(viewPillRule).not.toMatch(/\btransform\b/)
    expect(viewPillActiveRule).not.toMatch(/\btransform\b/)
    expect(viewPillSelectedRule).toContain('font-weight: 500;')
    expect(viewPillSelectedRule).not.toContain('dsh-view-pill-settle')
    expect(ordinaryRoot).not.toContain('@keyframes dsh-view-pill-settle')

    const addRule = ordinaryInput.match(/(?:^|\n)\.add\s*\{([^}]*)\}/)?.[1] ?? ''
    const addActiveRule = ordinaryInput.match(/(?:^|\n)\.add:active:not\(:disabled\)\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(addRule).not.toMatch(/\btransform\b/)
    expect(addActiveRule).not.toMatch(/\btransform\b/)
  })

  it('suppresses the redundant single-crumb classic title when the leading slot supplies a title while preserving subagent breadcrumbs', () => {
    expect(css).toMatch(/\.titleRow:has\(> \.headerLeading \[data-conversation-leading-title\]\) \{\s*--single-crumb-display: none;/)
    expect(css).toMatch(/\.crumbs:not\(:has\(\.crumbSep\)\) \{\s*display: var\(--single-crumb-display, flex\);/)
  })
})
