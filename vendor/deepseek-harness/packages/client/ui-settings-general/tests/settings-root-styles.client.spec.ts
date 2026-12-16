/** Settings carrier geometry is independent of contributed launcher markup. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/SettingsRoot.module.css', import.meta.url), 'utf8')
const updateCss = readFileSync(new URL('../src/client/DesktopUpdateIndicator.module.css', import.meta.url), 'utf8')

it('keeps the indicator carrier full-width without inspecting account state', () => {
  // The desktop insets the full-width carrier by the 2px focus gutter on each side.
  expect(css).toMatch(/\.triggerRow\s*\{[^}]*width: calc\(100% - 4px\);[^}]*margin: 4px 2px;/)
  expect(css).not.toContain('data-signed-out')
  expect(css).toMatch(/\.triggerRow\.railRow\s*\{[^}]*width: 36px;/)
})

it('centers the nav glyph in a fixed 16px seat so it shares the label center', () => {
  // A bare inline svg in .navCell rides the 22px line box and lands ~3px high.
  expect(css).toMatch(
    /\.navIcon\s*\{[^}]*display: flex;[^}]*align-items: center;[^}]*justify-content: center;[^}]*width: 16px;[^}]*height: 16px;/,
  )
})

it('uses the calibrated modal panel base, translucent mask and rail, subtle search slot, and defined hover/active tokens', () => {
  expect(css).toMatch(/\.mask\s*\{[^}]*background:\s*var\(--dsh-modal-mask-bg,\s*var\(--dsw-alias-bg-mask-1\)\);[^}]*backdrop-filter:\s*var\(--dsh-modal-backdrop-filter,\s*none\);/)
  expect(css).toMatch(/\.panel\s*\{[^}]*--dsw-elevation-stroke-color:\s*var\(--dsw-alias-border-l2\);/)
  expect(css).toMatch(/\.panel::before\s*\{[^}]*background:\s*var\(--dsh-modal-panel-bg,\s*var\(--dsh-panel-bg,\s*var\(--dsw-alias-bg-base\)\)\);/)
  expect(css).not.toContain('--dsh-panel-elevated-bg')
  expect(css).toMatch(/\.nav\s*\{[^}]*background:\s*var\(--dsh-panel-rail-bg,\s*transparent\);[^}]*border-right:\s*0\.5px solid var\(--dsw-alias-border-l1\);/)
  expect(css).toMatch(/\.searchInput\s*\{[^}]*background:\s*var\(--dsh-panel-subtle-bg,\s*var\(--dsw-alias-interactive-bg-hover\)\);/)
  expect(css).not.toContain('--dsw-specific-sidebar-nav-item-hover')
  expect(css).toMatch(/\.navCell:hover\s*\{[^}]*background:\s*var\(--dsh-sidebar-row-hover-bg,\s*var\(--dsw-alias-interactive-bg-hover\)\);/)
  expect(css).toMatch(/\.navCell\.active\s*\{[^}]*background:\s*var\(--dsh-sidebar-row-selected-bg,\s*var\(--dsw-alias-interactive-bg-active\)\);/)
  expect(css).toMatch(/\.result:hover\s*\{[^}]*background:\s*var\(--dsh-sidebar-row-hover-bg,\s*var\(--dsw-alias-interactive-bg-hover\)\);/)
})

it('anchors the docked sidebar notice to the full footer dock without hardcoded overflow min-width', () => {
  expect(css).toMatch(
    /:global\(\[data-dsh-sidebar-dock='true'\]\)\s+\.root:not\(\.railRoot\)\s+\.noticeRow\s*\{[^}]*position: static;/,
  )
  expect(css).toMatch(
    /:global\(\[data-dsh-sidebar-dock='true'\]\)\s+\.root:not\(\.railRoot\)\s+\.notice\s*\{[^}]*inset-inline: 0;[^}]*bottom: calc\(100% \+ 6px\);[^}]*min-width: 0;/,
  )
  expect(css).not.toMatch(/\.notice\s*\{[^}]*min-width:\s*244px/)
})

it('publishes --dsh-status-seat-size so compact status indicators align with the 28px dock and 36px rail without overflow', () => {
  expect(css).toMatch(/\.statusSeat\s*\{[^}]*--dsh-status-seat-size:\s*36px;/)
  expect(css).toMatch(
    /:global\(\[data-dsh-sidebar-dock='true'\]\)\s+\.triggerRow:not\(\.railRow\)\s+\.statusSeat\s*\{[^}]*--dsh-status-seat-size:\s*28px;[^}]*width:\s*28px;[^}]*height:\s*28px;/,
  )
  expect(updateCss).toMatch(/\.indicator\s*\{[^}]*width:\s*var\(--dsh-status-seat-size,\s*36px\);[^}]*height:\s*var\(--dsh-status-seat-size,\s*36px\);[^}]*border:\s*0\.5px solid/)
})

it('uses restrained single-border focus feedback on .searchInput without stacked focus-visible rings or glow halos', () => {
  expect(css).not.toMatch(/\.searchInput:focus-visible\s*\{/)
  const focusRule = css.match(/\.searchInput:focus[^{]*\{([^}]*)\}/)?.[1] ?? ''
  expect(focusRule).toContain('border-color:')
  expect(focusRule).not.toMatch(/0 0 0 (?:1|3|3\.5)px/)
  expect(focusRule).not.toMatch(/\boutline\s*:/)
})

it('renders the docked settings fallback trigger as a centered 28px icon-only button without clipping its label', () => {
  expect(css).toMatch(
    /:global\(\[data-dsh-sidebar-dock='true'\]\)\s+\.trigger:not\(\.rail\)\s*\{[^}]*flex:\s*none;[^}]*width:\s*28px;[^}]*height:\s*28px;[^}]*gap:\s*0;[^}]*padding:\s*0;[^}]*justify-content:\s*center;/,
  )
  expect(css).toMatch(
    /:global\(\[data-dsh-sidebar-dock='true'\]\)\s+\.trigger:not\(\.rail\)\s+span\s*\{[^}]*display:\s*none;/,
  )
})
