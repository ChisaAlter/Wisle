import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

function readStyles(path: string): string {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
}

const conversationCss = readStyles('../src/client/skeleton/ConversationRoot.module.css')
const inputBarCss = readStyles('../src/client/skeleton/InputBar.module.css')

/** Return the body of the rule whose selector list starts with `selector`. */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)${escaped}(?=[\\s,{:\\[]|$)[^{]*\\{([^}]*)\\}`).exec(css)
  expect(match, `missing ${selector} rule`).not.toBeNull()
  return match?.[1] ?? ''
}

// The desktop overlays its composer on the floor of the transcript column (a glass seat over a faded band), where
// upstream's seat is a sticky block that takes the column's free space; the stacking contract is the part both share.
describe('docked composer seat styles', () => {
  // `:where(:scope, *)` keeps the phase ancestor reachable when isolation scopes this sheet below a hoc layer.
  const seat = rule(conversationCss, ".root[data-phase='active'] :where(:scope, *) .composerSeat,")

  it('overlays the seat on the floor of the column at one steady stacking rank, lifted only while a trigger menu is open', () => {
    expect(seat).toMatch(/position:\s*absolute;/)
    expect(seat).toMatch(/bottom:\s*0;/)
    expect(seat).toMatch(/z-index:\s*7;/)
    // The desktop's one other rank lifts the seat above the back-to-bottom control (z-index 8) while an @/slash menu is open.
    const ranked = [...conversationCss.matchAll(/([^{}]*\.composerSeat[^{}]*)\{([^}]*)\}/g)]
      .filter(([, , body]) => body !== undefined && /z-index/.test(body))
    expect(ranked).toHaveLength(2)
    expect(rule(conversationCss, ".root[data-phase='active'] .composerSeat[data-has-trigger-menu]")).toMatch(/z-index:\s*9;/)
    expect(conversationCss).toContain(".embeddedBody[data-content-phase='active'] .composerSeat[data-has-trigger-menu]")
  })

  it('keeps embedded composer seats transparent over wallpaper, gradient, and transparent themes', () => {
    expect(conversationCss).toMatch(/\.embeddedBody\s*\{[^}]*height:\s*100%;/)
    expect(conversationCss).toContain(".embeddedBody[data-content-phase='active'] .composerSeat")
    expect(conversationCss).toContain("html[data-dsh-wallpaper]) .embeddedBody[data-content-phase='active'] .composerSeat")
    expect(conversationCss).toContain("html[data-dsh-gradient]) .embeddedBody[data-content-phase='active'] .composerSeat")
    expect(conversationCss).toContain("html[data-dsh-transparent]) .embeddedBody[data-content-phase='active'] .composerSeat")
  })

  it('lets a forwarded Session View own its scroller when it contains a composer overlay', () => {
    const views = ":where([data-slot-factory-children='conversation.content:views'])"
    const session = ":global([data-slot='conversation.session'])"
    const area = rule(conversationCss, `.scrollBody > ${views} > ${session}:where(:scope, *) > .viewArea:has([data-conversation-composer-overlay])`)
    expect(area).toMatch(/flex:\s*1 1 0;/)
    expect(area).toMatch(/min-height:\s*0;/)
    expect(area).toMatch(/overflow:\s*hidden;/)
  })

  it('stops the scrollport\'s published heights and the end inset at the seat, which reads none of them', () => {
    const base = rule(conversationCss, '.composerSeat')
    for (const name of ['--dsh-composer-height', '--dsh-conversation-viewport-height', '--dsh-chat-end-inset']) {
      expect(base, name).toMatch(new RegExp(`${name}:\\s*initial;`))
    }
    // The seat is the composer's only shared ancestor; no descendant of it reads either measurement.
    for (const file of ['InputBar.module.css', 'TodoPanel.module.css', 'ContextMeter.module.css', 'ConversationRoot.module.css']) {
      const readers = [...readStyles(`../src/client/skeleton/${file}`).matchAll(/var\(--dsh-(?:composer-height|conversation-viewport-height)/g)]
      expect(readers, file).toEqual([])
    }
  })

  it('follows the Session panel entrance and exit on the scrollport alone, while the probe inside it carries the mark', () => {
    expect(rule(conversationCss, '.scrollBody')).not.toMatch(/transition:/)
    expect(rule(conversationCss, '.scrollBody:has([data-session-panel-moving])'))
      .toMatch(/transition:\s*padding-inline-end 160ms cubic-bezier\(0\.4, 0, 0\.2, 1\);/)
  })

  it('turns off the scrollport overscroll and scroll anchoring that a View marks inside it', () => {
    expect(rule(conversationCss, ".scrollBody:has([data-conversation-overscroll='none'])")).toMatch(/overscroll-behavior-y:\s*none;/)
    expect(rule(conversationCss, ".scrollBody:has([data-conversation-scroll-anchor='none'])")).toMatch(/overflow-anchor:\s*none;/)
  })
})

describe('input bar resize and collapsed bar styles', () => {
  it('keeps resized width bounded by the unified axis or standalone fallback instead of 100%', () => {
    const resizedRule = rule(inputBarCss, '.card[data-composer-resized-width]')
    expect(resizedRule).toContain('min(100%, var(--dsh-composer-resized-width, var(--dsh-composer-card-max-width)))')
    expect(resizedRule).not.toMatch(/max-width:\s*100%;/)
  })

  it('keeps collapsed bar full-width, directly editable on one horizontally scrollable line, and free of horizontal scale', () => {
    const collapsedCard = rule(inputBarCss, '.card[data-composer-collapsed]')
    expect(collapsedCard).not.toContain('380px')
    expect(collapsedCard).not.toMatch(/max-width:/)
    expect(collapsedCard).toMatch(/cursor:\s*text;/)

    const collapsedInput = rule(inputBarCss, '.card[data-composer-collapsed] .input')
    expect(collapsedInput).toMatch(/white-space:\s*pre;/)
    expect(collapsedInput).toMatch(/overflow-x:\s*auto;/)
    expect(collapsedInput).toMatch(/cursor:\s*text;/)
    expect(collapsedInput).not.toContain('text-overflow: ellipsis')

    const collapseKeyframes = /@keyframes composer-collapse-in\s*\{([\s\S]*?)\n\}/.exec(inputBarCss)?.[1] ?? ''
    const expandKeyframes = /@keyframes composer-expand-in\s*\{([\s\S]*?)\n\}/.exec(inputBarCss)?.[1] ?? ''
    expect(collapseKeyframes).not.toContain('scale(')
    expect(expandKeyframes).not.toContain('scale(')
  })

  it('aligns composer dock flush with the card, centers trailing stats, keeps symmetric vertical gaps, and keeps dock box in flow while hidden when collapsed', () => {
    const rootRule = rule(inputBarCss, '.root')
    expect(rootRule).toMatch(/position:\s*relative;/)
    expect(rootRule).not.toMatch(/container-type:/)
    expect(rootRule).toContain('padding: 0 var(--dsh-composer-side-clearance) 6px;')

    expect(inputBarCss).not.toContain('.root:not(.hero)::before')
    expect(inputBarCss).not.toMatch(/backdrop-filter:\s*blur\(20px\)/)
    expect(conversationCss).toContain('@property --dsh-composer-live-height')
    expect(conversationCss).toMatch(/mask-image:\s*linear-gradient\([\s\S]*--dsh-composer-live-height/)
    expect(conversationCss).toContain('--dsh-chat-content-width: var(--dsh-chat-visible-width);')
    expect(conversationCss).toContain('--dsh-chat-visible-width: var(--dsh-chat-user-width, min(var(--dsh-chat-content-width-resolved), 720px));')
    expect(conversationCss).toContain('--dsh-composer-card-max-width: calc(var(--dsh-chat-content-width) + 32px);')
    expect(rule(conversationCss, ".root[data-phase='active'] :where(:scope, *) .composerSeat,")).toMatch(/background:\s*transparent;/)

    const dockShellRule = rule(inputBarCss, '.dockShell')
    expect(dockShellRule).toMatch(/container-type:\s*inline-size;/)
    expect(dockShellRule).toContain('max-width: min(100%, var(--dsh-composer-resized-width, var(--dsh-composer-card-max-width)));')

    const dockRule = rule(inputBarCss, '.dock')
    expect(dockRule).toContain('--dsh-dock-row-height: calc(24px + var(--dsh-content-font-delta-secondary, 0px));')
    expect(dockRule).toMatch(/grid-template-columns:\s*minmax\(96px,\s*1fr\)\s+minmax\(0,\s*max-content\)\s+minmax\(96px,\s*1fr\);/)
    expect(dockRule).toMatch(/grid-auto-rows:\s*var\(--dsh-dock-row-height\);/)
    expect(dockRule).toMatch(/margin-top:\s*6px;/)
    expect(dockRule).toMatch(/padding:\s*0;/)
    expect(dockRule).toMatch(/min-height:\s*var\(--dsh-dock-row-height\);/)

    const dockLeadingRule = rule(inputBarCss, '.dockLeading')
    expect(dockLeadingRule).toMatch(/grid-column:\s*1;/)
    expect(dockLeadingRule).toMatch(/justify-self:\s*start;/)
    expect(dockLeadingRule).toMatch(/box-sizing:\s*border-box;/)
    expect(dockLeadingRule).toMatch(/padding-inline-start:\s*20px;/)
    expect(dockLeadingRule).toMatch(/overflow:\s*hidden;/)

    const dockLeadingChildRule = rule(inputBarCss, '.dockLeading > *')
    expect(dockLeadingChildRule).toMatch(/min-width:\s*0;/)
    expect(dockLeadingChildRule).toMatch(/max-width:\s*100%;/)

    const dockLeadingFullWidthRule = rule(inputBarCss, '.dock:not([data-has-trailing]) .dockLeading')
    expect(dockLeadingFullWidthRule).toMatch(/grid-column:\s*1 \/ -1;/)

    const dockTrailingRule = rule(inputBarCss, '.dockTrailing')
    expect(dockTrailingRule).toMatch(/grid-column:\s*2;/)
    expect(dockTrailingRule).toMatch(/justify-self:\s*center;/)
    expect(dockTrailingRule).toMatch(/overflow:\s*hidden;/)

    const dockTrailingChildRule = rule(inputBarCss, '.dockTrailing > *')
    expect(dockTrailingChildRule).toMatch(/min-width:\s*0;/)
    expect(dockTrailingChildRule).toMatch(/max-width:\s*100%;/)

    const heroDockRule = rule(inputBarCss, '.hero .dock')
    expect(heroDockRule).toMatch(/margin-top:\s*8px;/)

    const narrowOneRowSection = /@container\s*\(width\s*<\s*620px\)\s*\{([\s\S]*?\n\})/.exec(inputBarCss)?.[1] ?? ''
    expect(narrowOneRowSection).toContain('grid-template-columns: minmax(96px, auto) minmax(0, 1fr);')

    const narrowCompactSection = /@container\s*\(width\s*<\s*480px\)\s*\{([\s\S]*?\n\})/.exec(inputBarCss)?.[1] ?? ''
    expect(narrowCompactSection).toContain('grid-template-columns: minmax(84px, auto) minmax(0, 1fr);')
    expect(narrowCompactSection).toContain('padding-inline-start: 8px;')
    expect(narrowCompactSection).toContain('max-width: min(176px, 48cqi);')
    expect(narrowCompactSection).toContain('--dsh-stats-secondary-display: none;')
    expect(narrowCompactSection).toContain('--dsh-peak-valley-countdown-display: none;')

    const collapsedDockShellRule = rule(inputBarCss, '.root[data-composer-collapsed] .dockShell')
    expect(collapsedDockShellRule).toMatch(/opacity:\s*0;/)
    expect(collapsedDockShellRule).toMatch(/visibility:\s*hidden;/)
    expect(collapsedDockShellRule).toMatch(/pointer-events:\s*none;/)
    expect(collapsedDockShellRule).toMatch(/user-select:\s*none;/)
    expect(collapsedDockShellRule).not.toMatch(/\bdisplay:\s*none\b/)
    expect(collapsedDockShellRule).not.toMatch(/\bheight:\s*0\b/)
  })
})
