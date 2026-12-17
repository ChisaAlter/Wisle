/**
 * Cross-mode desktop chrome parity invariants in AppFrame.module.css.
 *
 * Classic and desktopTabs frames share one outer L0 chrome canvas (`.frame`)
 * and one SSOT topbar height token (`--dsh-desktop-topbar-height: 40px`) across
 * Windows, Linux, and macOS so switching layouts never shifts sidebar colors,
 * gradients, or top-strip geometry.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/AppFrame.module.css', import.meta.url)), 'utf8')
const rulesText = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
const baseThemeCss = readFileSync(fileURLToPath(new URL('../../ui-theme/src/styles/base.css', import.meta.url)), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ')
const skinsThemeCss = readFileSync(fileURLToPath(new URL('../../ui-theme/src/styles/skins.css', import.meta.url)), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ')
const sessionTabBarCss = readFileSync(fileURLToPath(new URL('../../ui-workspace/src/client/SessionTabBar.module.css', import.meta.url)), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ')

interface CssRuleBlock {
  selector: string
  body: string
}

function parseRuleBlocks(source: string): CssRuleBlock[] {
  const blocks: CssRuleBlock[] = []
  for (const [, selector = '', body = ''] of source.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const normalized = selector.trim().replace(/\s+/g, ' ')
    if (normalized.length > 0) blocks.push({ selector: normalized, body })
  }
  return blocks
}

describe('AppFrame.module.css macOS desktopTabs parity', () => {
  const blocks = parseRuleBlocks(rulesText)

  it('unifies .frame L0 chrome and .sidebarCol across Classic and desktopTabs without macOS classic vibrancy drift', () => {
    const frameBlock = blocks.find(block => block.selector === '.frame')
    expect(frameBlock?.body).toMatch(/background:\s*var\(--dsh-chrome-topbar-bg,\s*var\(--dsw-alias-bg-base\)\);/)
    expect(frameBlock?.body).toMatch(/background-image:\s*var\(--dsh-chrome-topbar-pattern,\s*none\);/)

    const darwinFrameRules = blocks.filter(
      block => block.selector.includes("data-platform='darwin'")
        && block.selector.includes('.frame')
        && !block.selector.includes('.topbarLeading')
        && !block.selector.includes('data-sidebar-collapsed'),
    )
    expect(darwinFrameRules).toEqual([])

    const sidebarCol = blocks.find(block => block.selector === '.sidebarCol')
    expect(sidebarCol?.body).toMatch(/background-color:\s*var\(--dsh-sidebar-rail-fill,\s*var\(--dsw-specific-sidebar-fill\)\);/)
    expect(sidebarCol?.body).toMatch(/background-image:\s*var\(--dsh-sidebar-ambient-wash,\s*none\);/)

    const classicSidebarCol = blocks.find(block => block.selector === '.frame:not([data-desktop-tabs]) .sidebarCol')
    expect(classicSidebarCol?.body).not.toContain('--dsh-chrome-topbar-pattern')
    expect(classicSidebarCol?.body).not.toMatch(/background-image\s*:/)

    const tabsSidebarCol = blocks.find(block => block.selector === '.frame[data-desktop-tabs] .sidebarCol')
    expect(tabsSidebarCol?.body).not.toMatch(/background(?:-color|-image)?\s*:/)
  })

  it('keeps classic workspace regions painted with L2 workspace surface tokens', () => {
    const classicCenter = blocks.find(block => block.selector === '.frame:not([data-desktop-tabs]) .centerCol')
    expect(classicCenter?.body).toMatch(/background-color:\s*var\(--dsh-workspace-surface-bg,\s*var\(--dsw-alias-bg-base\)\);/)
    expect(classicCenter?.body).toMatch(/background-image:\s*var\(--dsh-workspace-surface-pattern,\s*none\);/)
  })

  it('keeps macOS collapsed leading clearance scoped out of desktopTabs', () => {
    const clearanceRules = blocks.filter(
      block => block.selector.includes("data-platform='darwin'")
        && block.body.includes('--dsh-frame-leading-clearance'),
    )
    expect(clearanceRules).toHaveLength(2)
    for (const rule of clearanceRules) {
      expect(rule.selector).toContain(':not([data-desktop-tabs])')
    }
  })

  it('consumes SSOT --dsh-desktop-topbar-height across both Classic and desktopTabs chrome', () => {
    const topbar = blocks.find(block => block.selector === '.desktopTopbar')
    const classicCaptionDrag = blocks.find(block => block.selector === '.captionDrag')
    const captionDrag = blocks.find(block => block.selector === '.frame[data-desktop-tabs] .captionDrag')
    const workspaceSurface = blocks.find(block => block.selector === '.workspaceSurface')
    const sidebarHandle = blocks.find(block => block.selector === ".frame[data-desktop-tabs] > .handle[data-side='sidebar']")

    expect(topbar?.body).toMatch(/height:\s*var\(--dsh-desktop-topbar-height,\s*40px\);/)
    expect(classicCaptionDrag?.body).toMatch(/height:\s*var\(--dsh-desktop-topbar-height,\s*40px\);/)
    expect(captionDrag?.body).toMatch(/height:\s*var\(--dsh-desktop-topbar-height,\s*40px\);/)
    expect(sidebarHandle?.body).toMatch(/top:\s*var\(--dsh-desktop-topbar-height,\s*40px\);/)
    expect(workspaceSurface?.body).toMatch(/border-radius:\s*var\(--dsh-workspace-radius,[^;]+\);\s*corner-shape:\s*round;/)
  })

  it('defines platform-concentric corner and SSOT topbar tokens in base.css without skin radius overrides', () => {
    const baseBlocks = parseRuleBlocks(baseThemeCss)
    const rootBlock = baseBlocks.find(block => block.selector === ':root')
    expect(rootBlock?.body).toMatch(/--dsh-desktop-topbar-height:\s*40px;/)
    expect(rootBlock?.body).toMatch(/--dsh-sidebar-top-control-size:\s*28px;/)
    expect(rootBlock?.body).toMatch(/--dsh-sidebar-top-control-gap:\s*6px;/)
    expect(rootBlock?.body).toMatch(/--dsh-window-corner-radius:\s*20px;/)
    expect(rootBlock?.body).toMatch(/--dsh-workspace-inset:\s*6px;/)
    expect(rootBlock?.body).toMatch(/--dsh-workspace-radius:\s*14px;/)
    expect(rootBlock?.body).toMatch(/--dsh-tab-radius:\s*var\(--dsh-workspace-radius\);/)

    const winRule = baseBlocks.find(block =>
      block.selector.includes("html[data-platform='win32']") && block.selector.includes('html[data-native-window-frame]'),
    )
    expect(winRule?.body).toMatch(/--dsh-window-corner-radius:\s*8px;/)
    expect(winRule?.body).toMatch(/--dsh-workspace-inset:\s*4px;/)
    expect(winRule?.body).toMatch(/--dsh-workspace-radius:\s*8px;/)

    const maxRule = baseBlocks.find(block =>
      block.selector.includes('html[data-window-maximized]') && block.selector.includes('html[data-fullscreen]')
      && !block.selector.includes('win32') && !block.selector.includes('data-native-window-frame'),
    )
    expect(maxRule?.body).toMatch(/--dsh-window-corner-radius:\s*0px;/)
    expect(maxRule?.body).toMatch(/--dsh-workspace-radius:\s*8px;/)

    const winMaxRule = baseBlocks.find(block =>
      block.selector.includes("html[data-platform='win32'][data-window-maximized]")
      && block.selector.includes('html[data-native-window-frame][data-fullscreen]'),
    )
    expect(winMaxRule?.body).toMatch(/--dsh-workspace-radius:\s*8px;/)

    expect(skinsThemeCss).not.toMatch(/--dsh-workspace-radius\s*:/)
    expect(skinsThemeCss).not.toMatch(/--dsh-workspace-inset\s*:/)
    expect(skinsThemeCss).not.toMatch(/--dsh-tab-radius\s*:/)

    const tabBlocks = parseRuleBlocks(sessionTabBarCss)
    const tabRule = tabBlocks.find(block => block.selector === '.tab')
    expect(tabRule?.body).toMatch(/border:\s*none;/)
    expect(tabRule?.body).toMatch(/border-radius:\s*var\(--dsh-tab-radius,\s*var\(--dsh-workspace-radius,[^;]+\);/)
    expect(tabRule?.body).toMatch(/corner-shape:\s*round;/)
  })
})
