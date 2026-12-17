/**
 * macOS desktopTabs chrome parity invariants in AppFrame.module.css.
 *
 * Classic macOS vibrancy rules must stay scoped to non-phone, non-minimal,
 * non-desktopTabs frames so desktop top-tabs mode shares one seamless outer
 * chrome fill across `.desktopTopbar` and `.sidebarCol`, matching Windows and
 * Linux without a y=36px horizontal color seam.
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

  it('scopes macOS classic .sidebarCol wash and reduced-transparency fill away from desktopTabs, phone, and minimal', () => {
    const darwinSidebarRules = blocks.filter(
      block => block.selector.includes("data-platform='darwin'") && block.selector.includes('.sidebarCol'),
    )
    expect(darwinSidebarRules.length).toBeGreaterThanOrEqual(2)
    for (const rule of darwinSidebarRules) {
      expect(rule.selector).toContain(':not([data-desktop-tabs])')
      expect(rule.selector).toContain(':not([data-phone])')
      expect(rule.selector).toContain(':not([data-sidebar-drawer])')
      expect(rule.selector).toContain(':not([data-dsh-minimal])')
      // Keep negation wrappers inside :where() so skin rules (Codex/Claude) still win in classic mode.
      expect(rule.selector).toContain(':where(')
    }
  })

  it('lets .frame[data-desktop-tabs] use --dsh-chrome-topbar-bg on macOS without a transparent override', () => {
    const desktopTabsFrame = blocks.find(block => block.selector === '.frame[data-desktop-tabs]')
    expect(desktopTabsFrame?.body).toMatch(/background:\s*var\(--dsh-chrome-topbar-bg\);/)

    const darwinDesktopTabsFrame = blocks.find(
      block => block.selector.includes("data-platform='darwin'")
        && block.selector.includes('.frame[data-desktop-tabs]')
        && !block.selector.includes('.topbarLeading'),
    )
    expect(darwinDesktopTabsFrame).toBeUndefined()
  })

  it('scopes macOS .centerCol background to classic mode without a duplicate border-left hairline', () => {
    const darwinCenterRules = blocks.filter(
      block => block.selector.includes("data-platform='darwin'") && block.selector.includes('.centerCol'),
    )
    expect(darwinCenterRules).toHaveLength(1)
    expect(darwinCenterRules[0]?.selector).toContain(':not([data-desktop-tabs])')
    expect(darwinCenterRules[0]?.body).toMatch(/background:\s*var\(--dsw-alias-bg-base\);/)
    expect(darwinCenterRules[0]?.body).not.toMatch(/border-left\s*:/)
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

  it('uses a 40px desktopTopbar/captionDrag and concentric round workspaceSurface corners', () => {
    const topbar = blocks.find(block => block.selector === '.desktopTopbar')
    const captionDrag = blocks.find(block => block.selector === '.frame[data-desktop-tabs] .captionDrag')
    const workspaceSurface = blocks.find(block => block.selector === '.workspaceSurface')
    const sidebarHandle = blocks.find(block => block.selector === ".frame[data-desktop-tabs] > .handle[data-side='sidebar']")

    expect(topbar?.body).toMatch(/height:\s*40px;/)
    expect(captionDrag?.body).toMatch(/height:\s*40px;/)
    expect(sidebarHandle?.body).toMatch(/top:\s*40px;/)
    expect(workspaceSurface?.body).toMatch(/border-radius:\s*var\(--dsh-workspace-radius,[^;]+\);\s*corner-shape:\s*round;/)
  })

  it('defines platform-concentric corner tokens in base.css without skin radius overrides', () => {
    const baseBlocks = parseRuleBlocks(baseThemeCss)
    const rootBlock = baseBlocks.find(block => block.selector === ':root')
    expect(rootBlock?.body).toMatch(/--dsh-desktop-topbar-height:\s*40px;/)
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
