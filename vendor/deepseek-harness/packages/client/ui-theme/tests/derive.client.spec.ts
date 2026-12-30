import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseRules } from './stylesheet-scan.ts'
import { BUILTIN_THEME_FAMILIES, DEEPSEEK_FAMILY } from '../src/builtin-families.ts'
import { computeOpticalMaterial, computeOpticalMetrics, DEEPSEEK_SOLID_SURFACES } from '../src/optical-material.ts'
import { deriveThemePreview, deriveThemeTokens, contrastRatio, NAV_ITEM_ACTIVE_ACCENT_MIN_CONTRAST, NAV_ITEM_ACTIVE_MIN_CONTRAST, pickReadableText } from '../src/derive.ts'

const LIGHT = {
  accent: '#4176e6',
  background: '#ffffff',
  foreground: '#0f1115',
  contrast: 46,
}

const DARK = {
  accent: '#6ea8ff',
  background: '#151517',
  foreground: '#f5f5f5',
  contrast: 41,
}

describe('deriveThemeTokens', () => {
  it('keeps both thumbnail halves identical to the applied surfaces, including custom overrides', () => {
    for (const mode of ['light', 'dark'] as const) {
      for (const seeds of [...BUILTIN_THEME_FAMILIES.map(family => family[mode]), {
        ...LIGHT, overrides: { '--dsh-chrome-topbar-bg': '#aa3344', '--dsh-workspace-surface-bg': '' },
      }]) {
        const full = deriveThemeTokens(seeds, mode)
        expect(deriveThemePreview(seeds, mode)).toEqual({
          '--dsh-chrome-topbar-bg': full['--dsh-chrome-topbar-bg'],
          '--dsh-workspace-surface-bg': full['--dsh-workspace-surface-bg'],
          '--dsh-sidebar-row-selected-bg': full['--dsh-sidebar-row-selected-bg'],
        })
      }
    }
  })

  it('maps seeds onto the alias-layer names used by ThemePresenter', () => {
    const tokens = deriveThemeTokens(LIGHT)
    expect(tokens['--dsw-alias-bg-base']).toBe('#ffffff')
    expect(tokens['--dsw-alias-label-primary']).toBe('#0f1115')
    expect(tokens['--dsw-alias-label-primary-foreground']).toBe('#ffffff')
    expect(tokens['--dsw-alias-button-primary-fill']).toBe('#0f1115')
    expect(tokens['--dsw-alias-button-primary-hover']).not.toBe('#4176e6')
    expect(tokens['--dsw-alias-brand-primary']).toBe('#4176e6')
    expect(tokens['--dsw-alias-state-business-primary']).toBe('#4176e6')
    expect(tokens['--dsw-alias-button-info-fill']).toBe('#4176e6')
    expect(contrastRatio(tokens['--dsw-alias-label-primary-foreground']!, tokens['--dsw-alias-button-primary-fill']!)).toBeGreaterThanOrEqual(7)
    expect(contrastRatio(tokens['--dsw-alias-label-primary-foreground']!, tokens['--dsw-alias-button-primary-hover']!)).toBeGreaterThanOrEqual(7)

    const darkTokens = deriveThemeTokens(DARK)
    expect(darkTokens['--dsw-alias-button-primary-fill']).toBe(DARK.foreground)
    expect(darkTokens['--dsw-alias-button-primary-hover']).not.toBe(DARK.accent)
    expect(contrastRatio(darkTokens['--dsw-alias-label-primary-foreground']!, darkTokens['--dsw-alias-button-primary-fill']!)).toBeGreaterThanOrEqual(7)

    const warmAccentLight = deriveThemeTokens({ ...LIGHT, accent: '#eab308' })
    expect(warmAccentLight['--dsw-alias-button-primary-fill']).toBe('#0f1115')
    expect(warmAccentLight['--dsw-alias-label-primary-foreground']).toBe('#ffffff')
    expect(contrastRatio(warmAccentLight['--dsw-alias-label-primary-foreground']!, warmAccentLight['--dsw-alias-label-primary']!)).toBeGreaterThanOrEqual(7)
    expect(tokens['--dsw-specific-bubble']).toMatch(/^#/)
    expect(tokens['--dsw-specific-bubble']).not.toBe('#ffffff')
    expect(tokens['--dsw-specific-sidebar-fill']).not.toBe('#ffffff')
    expect(tokens['--dsw-alias-bg-layer-1']).toMatch(/^#/)
    expect(tokens['--dsw-alias-bg-layer-2']).toMatch(/^#/)
    expect(tokens['--dsw-alias-bg-overlay']).toMatch(/^#/)
    expect(tokens['--dsw-alias-label-secondary']).toMatch(/^#/)
    expect(tokens['--dsw-alias-border-l1']).toMatch(/^rgb\(/)
    expect(tokens['--dsw-alias-border-l2']).toMatch(/^rgb\(/)
    expect(tokens['--dsw-alias-state-error-primary']).toBe('#c53b2c')
    expect(tokens['--dsw-specific-sidebar-fill']).toMatch(/^#/)
  })

  it('uses the dark status palette on a dark canvas', () => {
    const tokens = deriveThemeTokens(DARK)
    expect(tokens['--dsw-alias-state-error-primary']).toBe('#ff7b72')
    expect(tokens['--dsw-alias-state-success-primary']).toBe('#3fb950')
    expect(tokens['--dsw-alias-state-warn-primary']).toBe('#d29922')
  })

  it('accepts 8-digit hex by dropping the alpha channel', () => {
    const tokens = deriveThemeTokens({
      accent: '#4176e6ff',
      background: '#ffffffff',
      foreground: '#0f1115aa',
      contrast: 46,
    })
    expect(tokens['--dsw-alias-bg-layer-1']).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('lets seed overrides win after derivation', () => {
    const tokens = deriveThemeTokens({
      ...LIGHT,
      overrides: {
        '--dsw-alias-brand-primary': '#ff00aa',
        '--dsw-alias-bg-base': '',
      },
    })
    expect(tokens['--dsw-alias-brand-primary']).toBe('#ff00aa')
    expect(tokens['--dsw-alias-bg-base']).toBe('#ffffff')
  })

  it('raises contrast by mixing more foreground into surfaces', () => {
    const soft = deriveThemeTokens({ ...LIGHT, contrast: 0 })
    const hard = deriveThemeTokens({ ...LIGHT, contrast: 100 })
    expect(soft['--dsw-alias-bg-layer-1']).not.toBe(hard['--dsw-alias-bg-layer-1'])
  })

  it('keeps paper nav-item active fills above the layer-2 contrast floor', () => {
    const tokens = deriveThemeTokens({
      accent: '#0f766e',
      background: '#f3efe6',
      foreground: '#1c1915',
      contrast: 50,
    })
    const layer2 = tokens['--dsw-alias-bg-layer-2']!
    const active = tokens['--dsw-specific-sidebar-nav-item-active']!
    const accent = tokens['--dsw-specific-sidebar-nav-item-active-accent']!
    expect(contrastRatio(active, layer2)).toBeGreaterThanOrEqual(NAV_ITEM_ACTIVE_MIN_CONTRAST)
    expect(contrastRatio(accent, layer2)).toBeGreaterThanOrEqual(NAV_ITEM_ACTIVE_ACCENT_MIN_CONTRAST)
    expect(contrastRatio(accent, layer2)).toBeGreaterThan(contrastRatio(active, layer2))
  })

  it('keeps switch track, thumb, and primary button fill strictly achromatic when custom foreground is colored', () => {
    const customLight = deriveThemeTokens({
      accent: '#4176e6',
      background: '#ffffff',
      foreground: '#132fb0',
      contrast: 46,
    })
    expect(customLight['--dsw-alias-switch-track-checked']).toBe('#0f1115')
    expect(customLight['--dsw-alias-switch-thumb-checked']).toBe('#ffffff')
    expect(customLight['--dsw-alias-button-primary-fill']).toBe('#0f1115')

    const customDark = deriveThemeTokens({
      accent: '#6ea8ff',
      background: '#151517',
      foreground: '#132fb0',
      contrast: 46,
    })
    expect(customDark['--dsw-alias-switch-track-checked']).toBe('#f5f5f5')
    expect(customDark['--dsw-alias-switch-thumb-checked']).toBe('#0f1115')
    expect(customDark['--dsw-alias-button-primary-fill']).toBe('#f5f5f5')
  })

  it('preserves explicit family control overrides (such as Claude terracotta) while keeping un-overridden seeds achromatic', () => {
    const overriddenLight = deriveThemeTokens({
      ...LIGHT,
      foreground: '#eef1f8',
      overrides: {
        '--dsw-alias-button-primary-fill': '#c96442',
        '--dsw-alias-button-primary-hover': '#b45333',
        '--dsw-alias-label-primary-foreground': '#fffdf8',
        '--dsw-alias-switch-track-checked': '#c96442',
        '--dsw-alias-switch-thumb-checked': '#fffdf8',
      },
    }, 'light')
    expect(overriddenLight['--dsw-alias-button-primary-fill']).toBe('#c96442')
    expect(overriddenLight['--dsw-alias-label-primary-foreground']).toBe('#fffdf8')
    expect(overriddenLight['--dsw-alias-switch-track-checked']).toBe('#c96442')
    expect(overriddenLight['--dsw-alias-switch-thumb-checked']).toBe('#fffdf8')

    const overriddenDark = deriveThemeTokens({
      ...DARK,
      foreground: '#1a1b1f',
      overrides: {
        '--dsw-alias-button-primary-fill': '#de7c5a',
        '--dsw-alias-switch-track-checked': '#de7c5a',
        '--dsw-alias-switch-thumb-checked': '#fffdf8',
      },
    }, 'dark')
    expect(overriddenDark['--dsw-alias-button-primary-fill']).toBe('#de7c5a')
    expect(overriddenDark['--dsw-alias-switch-track-checked']).toBe('#de7c5a')
    expect(overriddenDark['--dsw-alias-switch-thumb-checked']).toBe('#fffdf8')

    // Built-in Claude family retains terracotta clay across primary/info buttons and switches.
    const claude = BUILTIN_THEME_FAMILIES.find(item => item.id === 'claude')!
    const claudeLight = deriveThemeTokens(claude.light, 'light')
    const claudeDark = deriveThemeTokens(claude.dark, 'dark')
    expect(claudeLight['--dsw-alias-button-primary-fill']).toBe('#c96442')
    expect(claudeLight['--dsw-alias-button-info-fill']).toBe('#c96442')
    expect(claudeLight['--dsw-alias-switch-track-checked']).toBe('#c96442')
    expect(claudeDark['--dsw-alias-button-primary-fill']).toBe('#de7c5a')
    expect(claudeDark['--dsw-alias-button-info-fill']).toBe('#de7c5a')
    expect(claudeDark['--dsw-alias-switch-track-checked']).toBe('#de7c5a')

    // Built-in Codex dark lifts composer (#1d1d22) cleanly above surface (#131316) and frame (#0b0b0d).
    const codex = BUILTIN_THEME_FAMILIES.find(item => item.id === 'codex')!
    const codexDark = deriveThemeTokens(codex.dark, 'dark')
    expect(codexDark['--dsh-chrome-topbar-bg']).toBe('#0b0b0d')
    expect(codexDark['--dsh-workspace-surface-bg']).toBe('#131316')
    expect(codexDark['--dsh-composer-bg']).toBe('#1d1d22')
    expect(codexDark['--dsw-specific-input-major']).toBe('#1d1d22')
    expect(codexDark['--dsh-shell-frame-bg']).toBeUndefined()
  })
})

describe('pickReadableText', () => {
  it('prefers the candidate with the higher contrast against the background', () => {
    expect(pickReadableText('#ffffff', ['#eeeeee', '#111111'])).toBe('#111111')
    expect(pickReadableText('#111111', ['#0a0a0a', '#f5f5f5'])).toBe('#f5f5f5')
  })

  it('returns the first candidate when the list is empty-safe', () => {
    expect(pickReadableText('#ffffff', ['#222222'])).toBe('#222222')
    expect(pickReadableText('#ffffff', [])).toBeUndefined()
  })
})

describe('desktop top-tabs shell hierarchy across all builtin families', () => {
  const luminance = (hex: string): number => {
    const raw = hex.replace('#', '')
    const ch = (offset: number): number => {
      const value = Number.parseInt(raw.slice(offset, offset + 2), 16) / 255
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * ch(0) + 0.7152 * ch(2) + 0.0722 * ch(4)
  }

  it('guarantees non-inverted outer-frame vs workspace-card layering for every builtin light and dark palette', () => {
    for (const family of BUILTIN_THEME_FAMILIES) {
      if (family.id === 'deepseek') continue
      for (const mode of ['light', 'dark'] as const) {
        const tokens = deriveThemeTokens(family[mode], mode)
        const frame = tokens['--dsh-chrome-topbar-bg']
        const surface = tokens['--dsh-workspace-surface-bg']
        const tabActive = tokens['--dsh-chrome-tab-active-bg']
        const rowSelected = tokens['--dsh-sidebar-row-selected-bg']
        const buttonElevated = tokens['--dsw-alias-button-elevated-fill']
        const composer = tokens['--dsh-composer-bg']
        const panel = tokens['--dsh-panel-bg']
        const panelRail = tokens['--dsh-panel-rail-bg']
        const panelCard = tokens['--dsh-panel-card-bg']
        expect(frame, `${family.id}/${mode} frame`).toMatch(/^#[0-9a-f]{6}$/)
        expect(surface, `${family.id}/${mode} surface`).toMatch(/^#[0-9a-f]{6}$/)
        expect(tabActive, `${family.id}/${mode} tabActive`).toMatch(/^#[0-9a-f]{6}$/)
        expect(rowSelected, `${family.id}/${mode} rowSelected`).toMatch(/^#[0-9a-f]{6}$/)
        expect(buttonElevated, `${family.id}/${mode} buttonElevated`).toMatch(/^#[0-9a-f]{6}$/)
        expect(composer, `${family.id}/${mode} composer`).toMatch(/^#[0-9a-f]{6}$/)
        expect(panel, `${family.id}/${mode} panel`).toMatch(/^#[0-9a-f]{6}$/)
        expect(panelRail, `${family.id}/${mode} panelRail`).toMatch(/^#[0-9a-f]{6}$/)
        expect(panelCard, `${family.id}/${mode} panelCard`).toMatch(/^#[0-9a-f]{6}$/)
        // Legacy --dsh-shell-* relay variables are eliminated.
        expect(tokens['--dsh-shell-frame-bg']).toBeUndefined()
        expect(tokens['--dsh-shell-surface-bg']).toBeUndefined()
        // Active top tabs match the workspace surface background; sidebar selection stays independent.
        expect(tabActive, `${family.id}/${mode} tabActive === surface`).toBe(surface)
        expect(tokens['--dsh-chrome-tab-active-shadow']).toBe(
          'inset 0 0 0 0.5px var(--dsh-workspace-surface-border, var(--dsw-alias-border-l1))',
        )
        expect(luminance(surface!), `${family.id}/${mode} surface > frame`).toBeGreaterThan(luminance(frame!))
        expect(luminance(tabActive!), `${family.id}/${mode} tab > frame`).toBeGreaterThan(luminance(frame!))
        // Flat restrained sidebar selection: subtly shaded in light (never a raised white card), gently lifted in dark.
        if (mode === 'dark') {
          expect(luminance(rowSelected!), `${family.id}/${mode} row > frame`).toBeGreaterThan(luminance(frame!))
        } else {
          expect(luminance(rowSelected!), `${family.id}/${mode} row < frame`).toBeLessThan(luminance(frame!))
        }
        expect(tokens['--dsh-sidebar-row-selected-border'], `${family.id}/${mode} flat row border`).toBe('transparent')
        expect(tokens['--dsh-sidebar-row-selected-shadow'], `${family.id}/${mode} flat row shadow`).toBe('none')
        expect(luminance(panel!), `${family.id}/${mode} panel >= panelRail`).toBeGreaterThanOrEqual(luminance(panelRail!))
        expect(contrastRatio(frame!, surface!), `${family.id}/${mode} contrast`).toBeGreaterThanOrEqual(mode === 'light' ? 1.11 : 1.05)
        if (mode === 'dark') {
          // Dark workspace card must stay genuinely dark (never washed-out gray or bright accent tint).
          expect(luminance(surface!), `${family.id}/dark surface stays dark`).toBeLessThan(0.05)
          expect(luminance(composer!), `${family.id}/dark composer >= surface`).toBeGreaterThanOrEqual(luminance(surface!))
          // Settings panel cards must rise above the settings panel base (never inverted darker than backdrop).
          expect(luminance(panelCard!), `${family.id}/dark panelCard > panel`).toBeGreaterThan(luminance(panel!))
        } else {
          expect(luminance(panelCard!), `${family.id}/light panelCard >= panel`).toBeGreaterThanOrEqual(luminance(panel!))
        }
      }
    }
  })

  it('declares all desktop shell hierarchy tokens directly in both light and dark DeepSeek sheets without --dsh-shell-* relays', () => {
    const platformCss = readFileSync(fileURLToPath(new URL('../src/styles/design-platform.css', import.meta.url)), 'utf8')
    expect(platformCss).not.toContain('--dsh-shell-')
    const darkIdx = platformCss.indexOf('body[data-ds-dark-theme] {\n  --dsw-alias-bg-base:')
    expect(darkIdx).toBeGreaterThan(0)
    const lightBlock = platformCss.slice(0, darkIdx)
    const darkBlock = platformCss.slice(darkIdx)
    for (const token of [
      '--dsh-chrome-topbar-bg',
      '--dsh-workspace-surface-bg',
      '--dsh-chrome-tab-active-bg',
      '--dsh-sidebar-row-selected-bg',
      '--dsh-composer-bg',
      '--dsh-panel-elevated-bg',
    ]) {
      expect(lightBlock, `light ${token}`).toContain(`${token}:`)
      expect(darkBlock, `dark ${token}`).toContain(`${token}:`)
    }
    expect(lightBlock).toContain('--dsh-chrome-tab-bg: color-mix(in srgb, var(--dsh-workspace-surface-bg) 30%, transparent);')
    expect(lightBlock).toContain('--dsh-chrome-tab-hover-bg: color-mix(in srgb, var(--dsh-workspace-surface-bg) 65%, transparent);')
    expect(lightBlock).toContain('--dsh-chrome-tab-active-shadow: inset 0 0 0 0.5px var(--dsh-workspace-surface-border, var(--dsw-alias-border-l1));')
    expect(lightBlock).toContain('--dsh-workspace-surface-pattern: none;')
    const solidRules = parseRules(platformCss).filter(rule => rule.selectors.some(selector => selector.includes("[data-dsh-backdrop='solid']")))
    for (const { selectors, declarations } of solidRules) {
      expect(selectors[0]).toContain("[data-dsh-theme='deepseek']")
      for (const [key] of declarations) {
        expect(key).not.toMatch(/^--dsw-(?:alias|static)-|^--dsh-(?:chrome-topbar-bg|chrome-tab-active-bg|workspace-surface-bg|sidebar-bg|composer-bg)$/)
      }
    }
    for (const block of [lightBlock, darkBlock]) {
      expect(block).toContain('--dsh-chrome-topbar-bg: var(--dsw-specific-sidebar-fill);')
      expect(block).toContain('--dsh-sidebar-bg: var(--dsw-specific-sidebar-fill);')
      expect(block).toContain('--dsh-chrome-tab-active-bg: var(--dsh-workspace-surface-bg);')
      expect(block).toContain('--dsh-workspace-surface-bg: var(--dsw-alias-bg-base);')
      expect(block).toContain('--dsh-composer-bg: var(--dsw-specific-input-major);')
    }
    for (const mode of ['light', 'dark'] as const) {
      const surfaces = DEEPSEEK_SOLID_SURFACES[mode]
      expect(luminance(surfaces['--dsh-panel-card-bg'])).toBeGreaterThan(luminance(surfaces['--dsh-panel-bg']))
      expect(luminance(surfaces['--dsh-panel-bg'])).toBeGreaterThan(luminance(surfaces['--dsh-panel-rail-bg']))
    }
  })

  it('keeps the DSH palette, boot seeds, preview and optical surface colors in sync', () => {
    const rules = parseRules(readFileSync(fileURLToPath(new URL('../src/styles/design-platform.css', import.meta.url)), 'utf8'))
    for (const mode of ['light', 'dark'] as const) {
      const selectors = new Set([':root', 'body'])
      if (mode === 'dark') selectors.add('body[data-ds-dark-theme]')
      const palette = new Map(rules.filter(rule => rule.selectors.some(sel => selectors.has(sel))).flatMap(rule => rule.declarations))
      const resolve = (name: string) => {
        let value = palette.get(name)
        const seen = new Set<string>()
        while (value?.startsWith('var(') && !seen.has(value)) {
          seen.add(value)
          value = palette.get(value.slice(4, -1))
        }
        const rgb = value?.match(/^rgba?\((\d+), (\d+), (\d+)/)
        return rgb ? '#' + rgb.slice(1).map(n => Number(n).toString(16).padStart(2, '0')).join('') : value
      }
      const seeds = DEEPSEEK_FAMILY[mode]
      expect(resolve('--dsw-alias-bg-base')).toBe(seeds.background)
      expect(resolve('--dsw-alias-label-primary')).toBe(seeds.foreground)
      expect(resolve('--dsw-alias-state-business-primary')).toBe(seeds.accent)
      for (const [name, color] of Object.entries(DEEPSEEK_SOLID_SURFACES[mode])) {
        const source = name === '--dsh-panel-elevated-surface-bg' ? '--dsh-panel-elevated-bg' : name
        expect(resolve(source), `${mode} ${name}`).toBe(color)
      }
    }
  })

  it('routes menus through the single semantic formula, keeps material.css hex-free with DWM isolation, and scales 0-100 optical translucency', () => {
    const platformCss = readFileSync(fileURLToPath(new URL('../src/styles/design-platform.css', import.meta.url)), 'utf8')
    const materialCss = readFileSync(fileURLToPath(new URL('../src/styles/material.css', import.meta.url)), 'utf8')
    expect(platformCss).toContain('html[data-dsh-backdrop] body')
    expect(platformCss).toContain('var(--dsh-l3-menu-alpha, 100%)')

    const materialRules = materialCss.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(materialRules).not.toContain('!important')
    expect(materialRules).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(materialRules).toContain('isolation: isolate;')
    expect(materialRules).not.toContain('transform: translateZ(0);')
    expect(materialRules).not.toContain('mask-composite:')
    expect(materialCss).toContain('background-clip: padding-box;')
    expect(materialCss).toContain("[data-dsh-frame-region='sidebar']")
    expect(materialCss).not.toContain('.sidebarCol')
    expect(materialCss).toContain("[data-dsh-backdrop='acrylic']")
    expect(materialCss).toContain("[data-dsh-backdrop='crystal']")

    // Full 0..100 optical material scaling across acrylic, crystal, gradient, wallpaper, solid, and flatChrome.
    const acrylic0 = computeOpticalMetrics({ backdrop: 'acrylic', mode: 'dark', glassOpacity: 0 })
    const acrylic40 = computeOpticalMetrics({ backdrop: 'acrylic', mode: 'dark', glassOpacity: 40 })
    const acrylic50 = computeOpticalMetrics({ backdrop: 'acrylic', mode: 'dark', glassOpacity: 50 })
    const acrylic100 = computeOpticalMetrics({ backdrop: 'acrylic', mode: 'dark', glassOpacity: 100 })
    expect(acrylic0.l0TintPercent).toBe(12)
    expect(acrylic0.l2SurfaceAlpha).toBe(20)
    expect(acrylic0.l3MenuAlpha).toBe(56)
    expect(acrylic0.composerBackdropFilter).toBe('none')
    expect(acrylic40.l0TintPercent).toBe(43)
    expect(acrylic40.l2SurfaceAlpha).toBe(47)
    expect(acrylic40.l3MenuAlpha).toBe(68)
    expect(acrylic40.l2SurfaceAlpha).toBeGreaterThan(acrylic40.l0TintPercent)
    expect(acrylic40.l2SurfaceAlpha).toBeLessThan(acrylic40.l3ComposerAlpha)
    expect(acrylic50.l0TintPercent).toBeGreaterThan(acrylic0.l0TintPercent)
    expect(acrylic50.l2SurfaceAlpha).toBeGreaterThan(acrylic0.l2SurfaceAlpha)
    expect(acrylic100.l0TintPercent).toBe(100)
    expect(acrylic100.l2SurfaceAlpha).toBe(100)
    expect(acrylic100.composerBackdropFilter).toBe('none')

    const crystal0 = computeOpticalMetrics({ backdrop: 'crystal', mode: 'light', glassOpacity: 0 })
    expect(crystal0.l0TintPercent).toBe(18)
    expect(crystal0.l2SurfaceAlpha).toBe(24)
    expect(crystal0.l3ComposerAlpha).toBe(48)
    expect(crystal0.l3MenuAlpha).toBe(56)
    expect(crystal0.composerBackdropFilter).toBe('none')
    expect(crystal0.highTranslucency).toBe(true)

    const solidDark = computeOpticalMetrics({ backdrop: 'solid', mode: 'dark', glassOpacity: 40 })
    expect(solidDark.l3MenuAlpha).toBe(68)
    expect(solidDark.modalBackdropFilter).toBe('blur(20px) saturate(145%)')
    const solidLight = computeOpticalMetrics({ backdrop: 'solid', mode: 'light', glassOpacity: 40 })
    expect(solidLight.l3MenuAlpha).toBe(74)
    const gradient40 = computeOpticalMetrics({ backdrop: 'gradient', mode: 'dark', glassOpacity: 40 })
    expect(gradient40.l0TintPercent).toBe(15)
    expect(gradient40.l2SurfaceAlpha).toBe(12)
    expect(gradient40.l3ComposerAlpha).toBe(40)
    expect(gradient40.l3MenuAlpha).toBe(61)
    expect(gradient40.composerBackdropFilter).toBe('blur(20px) saturate(140%)')
    expect(gradient40.modalBackdropFilter).toBe('blur(22px) saturate(150%)')
    const gradientLight40 = computeOpticalMetrics({ backdrop: 'gradient', mode: 'light', glassOpacity: 40 })
    expect(gradientLight40.l0TintPercent).toBe(15)
    expect(gradientLight40.l2SurfaceAlpha).toBe(12)
    expect(gradientLight40.l3ComposerAlpha).toBe(40)
    expect(gradientLight40.composerBackdropFilter).toBe('blur(20px) saturate(140%)')
    const gradientLowPower = computeOpticalMetrics({ backdrop: 'gradient', mode: 'dark', glassOpacity: 40, lowPowerGpu: true })
    expect(gradientLowPower.composerBackdropFilter).toBe('none')
    expect(gradientLowPower.modalBackdropFilter).toBe('blur(14px) saturate(135%)')

    const codexAcrylic = computeOpticalMaterial({ backdrop: 'acrylic', mode: 'dark', skin: 'codex', glassOpacity: 20 })
    expect(codexAcrylic['--dsh-material-solidity']).toBe('100%')
    expect(codexAcrylic['--dsh-l2-surface-alpha']).toBe('100%')
    expect(codexAcrylic['--dsh-workspace-surface-bg']).toBeUndefined()

    const acrylicTokens = computeOpticalMaterial({ backdrop: 'acrylic', mode: 'dark', glassOpacity: 40 })
    expect(acrylicTokens['--dsh-material-solidity']).toBe('40%')
    expect(acrylicTokens['--dsw-alias-bg-base']).toBe('color-mix(in srgb, #151517 43%, transparent)')
    expect(acrylicTokens['--dsh-chrome-topbar-bg']).toBe('color-mix(in srgb, #1b1b1c 22%, transparent)')
    expect(acrylicTokens['--dsw-specific-sidebar-fill']).toBe('color-mix(in srgb, #1b1b1c 22%, transparent)')
    expect(acrylicTokens['--dsh-workspace-surface-bg']).toBe('color-mix(in srgb, #151517 47%, transparent)')
    expect(acrylicTokens['--dsh-chrome-tab-active-bg']).toBe(acrylicTokens['--dsh-workspace-surface-bg'])
    expect(acrylicTokens['--dsw-alias-label-primary']).toBe('rgba(255, 255, 255, 0.96)')
    expect(acrylicTokens['--dsw-alias-label-tertiary']).toBe('rgba(255, 255, 255, 0.66)')
    expect(acrylicTokens['--dsw-alias-label-caption']).toBe('rgba(255, 255, 255, 0.52)')
    expect(acrylicTokens['--dsh-glass-text-shadow']).toBe('none')
    expect(acrylicTokens['--dsh-panel-elevated-bg']).toBeUndefined()

    const crystalDark40 = computeOpticalMaterial({ backdrop: 'crystal', mode: 'dark', glassOpacity: 40 })
    expect(crystalDark40['--dsw-alias-label-secondary']).toBe('rgba(255, 255, 255, 0.90)')
    expect(crystalDark40['--dsw-alias-label-tertiary']).toBe('rgba(255, 255, 255, 0.80)')
    expect(crystalDark40['--dsw-alias-label-caption']).toBe('rgba(255, 255, 255, 0.68)')
    expect(crystalDark40['--dsw-alias-label-dimmed']).toBe('rgba(255, 255, 255, 0.56)')
    expect(crystalDark40['--dsh-glass-text-shadow']).toBe('0 1px 2px rgba(0, 0, 0, 0.36)')

    const crystalLight40 = computeOpticalMaterial({ backdrop: 'crystal', mode: 'light', glassOpacity: 40 })
    expect(crystalLight40['--dsw-alias-label-secondary']).toBe('rgba(16, 22, 34, 0.86)')
    expect(crystalLight40['--dsw-alias-label-tertiary']).toBe('rgba(20, 28, 44, 0.74)')
    expect(crystalLight40['--dsw-alias-label-caption']).toBe('rgba(20, 28, 44, 0.62)')
    expect(crystalLight40['--dsw-alias-label-dimmed']).toBe('rgba(20, 28, 44, 0.50)')
    expect(crystalLight40['--dsh-glass-text-shadow']).toBe('0 1px 2px rgba(255, 255, 255, 0.45)')

    const crystalDark85 = computeOpticalMaterial({ backdrop: 'crystal', mode: 'dark', glassOpacity: 85 })
    expect(crystalDark85['--dsh-glass-text-shadow']).toBe('none')
  })

  it('enforces legible contrast on ambient gradient and wallpaper backdrops in light and dark modes', () => {
    const blendSrgbOverBg = (fgRgba: string, bgHex: string): string => {
      const m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/.exec(fgRgba)
      if (!m) return fgRgba
      const [r, g, b, a] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
      const bgR = Number.parseInt(bgHex.slice(1, 3), 16)
      const bgG = Number.parseInt(bgHex.slice(3, 5), 16)
      const bgB = Number.parseInt(bgHex.slice(5, 7), 16)
      const mix = (fg: number, bg: number) => Math.round(bg * (1 - a) + fg * a).toString(16).padStart(2, '0')
      return `#${mix(r, bgR)}${mix(g, bgG)}${mix(b, bgB)}`
    }

    // Worst-case backgrounds matching ambient-fluid.ts limits:
    // dark shader luminance cap Y <= 0.125 (neutral #636363 and typical blue-slate #223a48)
    // light shader luminance floor Y >= 0.68 (#d7d7d7)
    for (const backdrop of ['gradient', 'wallpaper'] as const) {
      const dark40 = computeOpticalMaterial({ backdrop, mode: 'dark', glassOpacity: 40 })
      const dark100 = computeOpticalMaterial({ backdrop, mode: 'dark', glassOpacity: 100 })
      expect(dark40['--dsh-glass-text-shadow']).toBe('0 1px 3px rgba(0, 0, 0, 0.55)')
      expect(dark100['--dsh-glass-text-shadow']).toBe('none')
      // Translucent painted backdrops preserve WCAG AA secondary contrast, 3.2+ tertiary contrast,
      // and a clear breathing typographic hierarchy without overwriting --dsw-alias-label-primary-bluish.
      expect(dark40['--dsw-alias-label-primary-bluish']).toBeUndefined()
      expect(
        contrastRatio(blendSrgbOverBg(dark40['--dsw-alias-label-secondary']!, '#636363'), '#636363'),
        `${backdrop} dark40 secondary`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrastRatio(blendSrgbOverBg(dark40['--dsw-alias-label-tertiary']!, '#636363'), '#636363'),
        `${backdrop} dark40 tertiary`,
      ).toBeGreaterThanOrEqual(3.2)
      expect(
        contrastRatio(blendSrgbOverBg(dark40['--dsw-alias-label-caption']!, '#636363'), '#636363'),
        `${backdrop} dark40 caption`,
      ).toBeGreaterThanOrEqual(2.4)
      expect(
        contrastRatio(dark40['--dsw-alias-state-error-primary']!, '#223a48'),
        `${backdrop} dark40 errorPrimary on ambient slate`,
      ).toBeGreaterThanOrEqual(4.5)
      // At 100% solidity, ambient vibrancy stops overriding the theme's solid text/link/border tokens.
      expect(dark100['--dsw-alias-label-secondary']).toBeUndefined()
      expect(dark100['--dsw-alias-link']).toBeUndefined()
      expect(dark100['--dsw-alias-border-l2']).toBeUndefined()

      const light40 = computeOpticalMaterial({ backdrop, mode: 'light', glassOpacity: 40 })
      const light100 = computeOpticalMaterial({ backdrop, mode: 'light', glassOpacity: 100 })
      expect(light40['--dsw-alias-label-primary-bluish']).toBeUndefined()
      expect(light40['--dsh-glass-text-shadow']).toBe('0 1px 2px rgba(255, 255, 255, 0.55)')
      expect(light100['--dsh-glass-text-shadow']).toBe('none')
      const secContrast = contrastRatio(blendSrgbOverBg(light40['--dsw-alias-label-secondary']!, '#d7d7d7'), '#d7d7d7')
      const terContrast = contrastRatio(blendSrgbOverBg(light40['--dsw-alias-label-tertiary']!, '#d7d7d7'), '#d7d7d7')
      const capContrast = contrastRatio(blendSrgbOverBg(light40['--dsw-alias-label-caption']!, '#d7d7d7'), '#d7d7d7')
      expect(secContrast, `${backdrop} light40 secondary`).toBeGreaterThanOrEqual(4.5)
      expect(terContrast, `${backdrop} light40 tertiary`).toBeGreaterThanOrEqual(3.2)
      expect(capContrast, `${backdrop} light40 caption`).toBeGreaterThanOrEqual(2.4)
      expect(secContrast).toBeGreaterThan(terContrast)
      expect(terContrast).toBeGreaterThan(capContrast)
      expect(
        contrastRatio(light40['--dsw-alias-state-error-primary']!, '#d7d7d7'),
        `${backdrop} light40 errorPrimary`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(light100['--dsw-alias-label-secondary']).toBeUndefined()
      expect(light100['--dsw-alias-link']).toBeUndefined()
      expect(light100['--dsw-alias-border-l2']).toBeUndefined()
    }

    // Non-DeepSeek derived themes also preserve WCAG >= 4.5 secondary / >= 3.2 tertiary contrast on ambient gradient.
    for (const familyId of ['amber', 'celadon', 'violet', 'midnight', 'paper', 'claude'] as const) {
      const family = BUILTIN_THEME_FAMILIES.find(item => item.id === familyId)!
      const darkBase = deriveThemeTokens(family.dark, 'dark')
      const darkAmbient = computeOpticalMaterial({ backdrop: 'gradient', mode: 'dark', glassOpacity: 40, baseTokens: darkBase })
      expect(darkAmbient['--dsw-alias-label-primary-bluish']).toBeUndefined()
      expect(
        contrastRatio(blendSrgbOverBg(darkAmbient['--dsw-alias-label-secondary']!, '#636363'), '#636363'),
        `${familyId} dark ambient secondary`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrastRatio(blendSrgbOverBg(darkAmbient['--dsw-alias-label-tertiary']!, '#636363'), '#636363'),
        `${familyId} dark ambient tertiary`,
      ).toBeGreaterThanOrEqual(3.2)
      expect(
        contrastRatio(darkAmbient['--dsw-alias-state-error-primary']!, '#223a48'),
        `${familyId} dark ambient errorPrimary`,
      ).toBeGreaterThanOrEqual(4.5)

      const lightBase = deriveThemeTokens(family.light, 'light')
      const lightAmbient = computeOpticalMaterial({ backdrop: 'gradient', mode: 'light', glassOpacity: 40, baseTokens: lightBase })
      expect(lightAmbient['--dsw-alias-label-primary-bluish']).toBeUndefined()
      expect(
        contrastRatio(blendSrgbOverBg(lightAmbient['--dsw-alias-label-secondary']!, '#d7d7d7'), '#d7d7d7'),
        `${familyId} light ambient secondary`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrastRatio(blendSrgbOverBg(lightAmbient['--dsw-alias-label-tertiary']!, '#d7d7d7'), '#d7d7d7'),
        `${familyId} light ambient tertiary`,
      ).toBeGreaterThanOrEqual(3.2)
    }

    // Solid mode stays untouched by ambient vibrancy overrides.
    const solidDark = computeOpticalMaterial({ backdrop: 'solid', mode: 'dark', glassOpacity: 40 })
    expect(solidDark['--dsw-alias-label-secondary']).toBeUndefined()
    expect(solidDark['--dsh-glass-text-shadow']).toBe('none')
  })

  it('aligns gradient active tabs with workspace fill and frost without inverting inactive tab fills', () => {
    const dark = computeOpticalMaterial({ backdrop: 'gradient', mode: 'dark', glassOpacity: 40 })
    expect(dark['--dsh-chrome-tab-bg']).toBeUndefined()
    expect(dark['--dsh-chrome-tab-hover-bg']).toBeUndefined()
    expect(dark['--dsh-chrome-tab-shadow']).toBeUndefined()
    expect(dark['--dsh-chrome-tab-active-bg']).toBe(dark['--dsh-workspace-surface-bg'])
    expect(dark['--dsh-chrome-tab-active-shadow']).toBe(
      'inset 0 0 0 0.5px var(--dsh-workspace-surface-border, var(--dsw-alias-border-l1))',
    )
    expect(dark['--dsh-gradient-frost']).toBe('none')
    expect(dark['--dsh-gradient-tab-frost']).toBe(dark['--dsh-gradient-frost'])
    expect(dark['--dsh-workspace-surface-bg']).toBe('color-mix(in srgb, #151517 12%, transparent)')
    expect(dark['--dsw-specific-input-major']).toBe('color-mix(in srgb, #2c2c2e 40%, transparent)')
    const light = computeOpticalMaterial({ backdrop: 'gradient', mode: 'light', glassOpacity: 40 })
    expect(light['--dsh-chrome-tab-bg']).toBeUndefined()
    expect(light['--dsh-chrome-tab-hover-bg']).toBeUndefined()
    expect(light['--dsh-chrome-tab-shadow']).toBeUndefined()
    expect(light['--dsh-chrome-tab-active-bg']).toBe(light['--dsh-workspace-surface-bg'])
    expect(light['--dsh-gradient-frost']).toBe('blur(20px) saturate(140%)')
    expect(light['--dsh-gradient-tab-frost']).toBe(light['--dsh-gradient-frost'])
    expect(light['--dsw-specific-input-major']).toBe('color-mix(in srgb, #ffffff 40%, transparent)')
    for (const mode of ['light', 'dark'] as const) {
      const low = computeOpticalMaterial({ backdrop: 'gradient', mode, glassOpacity: 40, lowPowerGpu: true })
      expect(low['--dsh-gradient-frost']).toBeUndefined()
      expect(low['--dsh-gradient-tab-frost']).toBeUndefined()
      let previous = computeOpticalMetrics({ backdrop: 'gradient', mode, glassOpacity: 0 })
      for (let glassOpacity = 1; glassOpacity <= 100; glassOpacity++) {
        const next = computeOpticalMetrics({ backdrop: 'gradient', mode, glassOpacity })
        expect(next.l0TintPercent).toBeGreaterThanOrEqual(previous.l0TintPercent)
        expect(next.l2SurfaceAlpha).toBeGreaterThanOrEqual(previous.l2SurfaceAlpha)
        expect(next.l3ComposerAlpha).toBeGreaterThanOrEqual(previous.l3ComposerAlpha)
        previous = next
      }
    }
  })

  it('unifies sidebar row selected and hover optical tokens as flat borderless tints across translucent backdrops', () => {
    for (const backdrop of ['gradient', 'wallpaper', 'acrylic', 'crystal'] as const) {
      const dark = computeOpticalMaterial({ backdrop, mode: 'dark', glassOpacity: 40 })
      expect(dark['--dsh-sidebar-row-selected-bg']).toBe(backdrop === 'gradient' ? 'rgba(234, 243, 255, 0.12)' : 'rgba(255, 255, 255, 0.085)')
      expect(dark['--dsh-sidebar-row-hover-bg']).toBe(backdrop === 'gradient' ? 'rgba(239, 245, 255, 0.075)' : 'rgba(255, 255, 255, 0.06)')
      expect(dark['--dsh-sidebar-row-selected-border']).toBe('transparent')
      expect(dark['--dsh-sidebar-row-selected-shadow']).toBe('none')
      expect(dark['--dsh-workspace-surface-shadow']).toBe('none')

      const light = computeOpticalMaterial({ backdrop, mode: 'light', glassOpacity: 40 })
      expect(light['--dsh-sidebar-row-selected-bg']).toBe(backdrop === 'gradient' ? 'rgba(255, 255, 255, 0.57)' : 'rgba(38, 49, 72, 0.065)')
      expect(light['--dsh-sidebar-row-hover-bg']).toBe(backdrop === 'gradient' ? 'rgba(255, 255, 255, 0.31)' : 'rgba(38, 49, 72, 0.048)')
      expect(light['--dsh-sidebar-row-selected-border']).toBe('transparent')
      expect(light['--dsh-sidebar-row-selected-shadow']).toBe(backdrop === 'gradient' ? 'inset 0 0 0 0.5px rgba(255, 255, 255, 0.52)' : 'none')
      expect(light['--dsh-workspace-surface-shadow']).toBe('none')
    }

    const transparentDark = computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'dark', glassOpacity: 40, transparent: true })
    expect(transparentDark['--dsh-sidebar-row-selected-bg']).toBe('rgba(255, 255, 255, 0.085)')
    expect(transparentDark['--dsh-sidebar-row-selected-border']).toBe('transparent')
    expect(transparentDark['--dsh-sidebar-row-selected-shadow']).toBe('none')

    const transparentLight = computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'light', glassOpacity: 40, transparent: true })
    expect(transparentLight['--dsh-sidebar-row-selected-bg']).toBe('rgba(38, 49, 72, 0.065)')
    expect(transparentLight['--dsh-sidebar-row-selected-border']).toBe('transparent')
    expect(transparentLight['--dsh-sidebar-row-selected-shadow']).toBe('none')

    const opaqueDark = computeOpticalMaterial({ backdrop: 'acrylic', mode: 'dark', glassOpacity: 100 })
    expect(opaqueDark['--dsh-sidebar-row-selected-bg']).toBe('#43454a')
    expect(opaqueDark['--dsh-sidebar-row-hover-bg']).toBeUndefined()
  })

  it('derives modal panel, translucent rail wash, and subtle slot tokens without opaque rail seams or card inversion', () => {
    // Solid, minimal, and Codex flatChrome keep 100% opaque modal panels and leave rail/subtle un-overridden.
    for (const input of [
      { backdrop: 'solid' as const, mode: 'dark' as const, glassOpacity: 40 },
      { backdrop: 'solid' as const, mode: 'light' as const, glassOpacity: 40 },
      { backdrop: 'gradient' as const, mode: 'dark' as const, glassOpacity: 40, minimal: true },
      { backdrop: 'acrylic' as const, mode: 'dark' as const, skin: 'codex' as const, glassOpacity: 40 },
    ]) {
      const tokens = computeOpticalMaterial(input)
      expect(tokens['--dsh-l3-modal-panel-alpha']).toBe('100%')
      expect(tokens['--dsh-modal-panel-bg']).toBeUndefined()
      expect(tokens['--dsh-modal-mask-bg']).toBeUndefined()
      expect(tokens['--dsh-panel-rail-bg']).toBeUndefined()
      expect(tokens['--dsh-panel-subtle-bg']).toBeUndefined()
      expect(tokens['--dsh-panel-elevated-bg']).toBeUndefined()
    }

    // Translucent backdrops calibrate a lifted frosted modal panel + light scrim
    // while keeping popovers/phone drawers high-contrast and the nav rail subtle.
    for (const backdrop of ['gradient', 'wallpaper', 'acrylic', 'crystal'] as const) {
      const dark = computeOpticalMaterial({ backdrop, mode: 'dark', glassOpacity: 40 })
      const expectedDarkAlpha = backdrop === 'acrylic' || backdrop === 'crystal' ? 53 : 46
      const expectedDarkElevatedAlpha = backdrop === 'acrylic' || backdrop === 'crystal' ? 86 : 84
      const expectedDarkBase = backdrop === 'acrylic' || backdrop === 'crystal' ? '#2b2b2c' : '#232324'
      expect(dark['--dsh-l3-modal-panel-alpha'], `${backdrop} dark alpha`).toBe(`${expectedDarkAlpha}%`)
      expect(dark['--dsh-modal-panel-bg'], `${backdrop} dark modal`).toBe(`color-mix(in srgb, ${expectedDarkBase} ${expectedDarkAlpha}%, transparent)`)
      expect(dark['--dsh-modal-mask-bg'], `${backdrop} dark mask`).toBe('rgba(0, 0, 0, 0.16)')
      expect(dark['--dsh-panel-rail-bg'], `${backdrop} dark rail`).toMatch(/^color-mix\(in srgb, #[0-9a-f]{6} 52%, transparent\)$/)
      expect(dark['--dsh-panel-subtle-bg'], `${backdrop} dark subtle`).toMatch(/^color-mix\(in srgb, #[0-9a-f]{6} 50%, transparent\)$/)
      expect(dark['--dsh-panel-elevated-surface-bg'], `${backdrop} dark elevated`).toContain(` ${expectedDarkElevatedAlpha}%, transparent)`)
      expect(dark['--dsw-alias-phone-drawer-canvas'], `${backdrop} dark phone drawer`).toContain(` ${expectedDarkElevatedAlpha}%, transparent)`)
      expect(dark['--dsh-panel-elevated-bg']).toBeUndefined()

      const light = computeOpticalMaterial({ backdrop, mode: 'light', glassOpacity: 40 })
      const expectedLightAlpha = backdrop === 'acrylic' || backdrop === 'crystal' ? 58 : 52
      const expectedLightElevatedAlpha = backdrop === 'acrylic' || backdrop === 'crystal' ? 88 : 87
      expect(light['--dsh-l3-modal-panel-alpha'], `${backdrop} light alpha`).toBe(`${expectedLightAlpha}%`)
      expect(light['--dsh-modal-panel-bg'], `${backdrop} light modal`).toBe(`color-mix(in srgb, #f9fafb ${expectedLightAlpha}%, transparent)`)
      expect(light['--dsh-modal-mask-bg'], `${backdrop} light mask`).toBe('rgba(0, 0, 0, 0.08)')
      expect(light['--dsh-panel-rail-bg'], `${backdrop} light rail`).toBe('color-mix(in srgb, #f5f6f7 60%, transparent)')
      expect(light['--dsh-panel-subtle-bg'], `${backdrop} light subtle`).toBe('color-mix(in srgb, #f5f6f7 58%, transparent)')
      expect(light['--dsh-panel-elevated-surface-bg'], `${backdrop} light elevated`).toContain(` ${expectedLightElevatedAlpha}%, transparent)`)
      expect(light['--dsw-alias-phone-drawer-canvas'], `${backdrop} light phone drawer`).toContain(` ${expectedLightElevatedAlpha}%, transparent)`)
    }

    // Transparent wallpaper keeps a luminous frosted modal surface, light mask, and subtle rail tint.
    const transparentDark = computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'dark', glassOpacity: 40, transparent: true })
    expect(transparentDark['--dsh-l3-modal-panel-alpha']).toBe('18%')
    expect(transparentDark['--dsh-modal-panel-bg']).toBe('color-mix(in srgb, #363637 18%, transparent)')
    expect(transparentDark['--dsh-modal-mask-bg']).toBe('rgba(0, 0, 0, 0.16)')
    expect(transparentDark['--dsh-panel-rail-bg']).toBe('rgba(0, 0, 0, 0.06)')
    expect(transparentDark['--dsh-panel-elevated-surface-bg']).toContain(' 76%, transparent)')

    const transparentLight = computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'light', glassOpacity: 40, transparent: true })
    expect(transparentLight['--dsh-l3-modal-panel-alpha']).toBe('26%')
    expect(transparentLight['--dsh-modal-panel-bg']).toBe('color-mix(in srgb, #f9fafb 26%, transparent)')
    expect(transparentLight['--dsh-modal-mask-bg']).toBe('rgba(0, 0, 0, 0.08)')

    // At 100% solidity, derived families keep their own panel/rail/subtle colors and fall back to the opaque mask.
    const claude = BUILTIN_THEME_FAMILIES.find(item => item.id === 'claude')!
    const claudeDarkBase = deriveThemeTokens(claude.dark, 'dark')
    const claudeDarkOpaque = computeOpticalMaterial({
      backdrop: 'gradient',
      mode: 'dark',
      skin: 'claude',
      glassOpacity: 100,
      baseTokens: claudeDarkBase,
    })
    expect(claudeDarkOpaque['--dsh-modal-panel-bg']).toBe('#211f1c')
    expect(claudeDarkOpaque['--dsh-modal-mask-bg']).toBeUndefined()
    expect(claudeDarkOpaque['--dsh-panel-rail-bg']).toBe('#1a1917')
    expect(claudeDarkOpaque['--dsh-panel-subtle-bg']).toBe('#282622')
  })

  it('derives complete surface, button, codeblock, diff, and overlay tokens across all built-in themes', () => {
    const requiredTokens = [
      '--dsw-alias-card-fill',
      '--dsw-alias-card-fill-hover',
      '--dsw-alias-card-tile-fill',
      '--dsw-alias-settings-card-fill',
      '--dsw-alias-bg-layer-3',
      '--dsw-alias-bg-module-platform',
      '--dsw-alias-bg-multi-select',
      '--dsw-alias-bg-document-preview',
      '--dsw-alias-bg-document-selection',
      '--dsw-alias-label-document-preview',
      '--dsw-alias-bg-skeleton',
      '--dsw-alias-phone-drawer-canvas',
      '--dsw-alias-button-elevated-fill',
      '--dsw-alias-button-floating-fill',
      '--dsw-alias-button-floating-hover',
      '--dsw-alias-button-ghost-active-fill',
      '--dsw-alias-button-ghost-active-hover',
      '--dsw-alias-interactive-bg-hover-solid',
      '--dsw-alias-markdown-code-block',
      '--dsw-alias-markdown-code-block-banner',
      '--dsw-alias-markdown-code-segment-selected',
      '--dsw-alias-markdown-code-segment-unselected',
      '--dsw-alias-markdown-citation',
      '--dsw-alias-markdown-placeholder',
      '--dsw-alias-markdown-tag',
      '--dsh-codeblock-bg',
      '--dsh-codeblock-header-bg',
      '--dsh-viewpill-track-bg',
      '--dsh-viewpill-active-bg',
      '--dsw-specific-sidebar-nav-item-active',
      '--dsw-specific-sidebar-nav-item-active-accent',
      '--dsw-specific-selector',
      '--dsw-specific-tip',
      '--dsw-specific-input-major',
      '--dsw-specific-login-input',
      '--dsw-specific-bubble',
      '--dsw-specific-bubble-highlight',
      '--dsw-alias-turn-trigger-bg',
      '--dsw-alias-turn-trigger-bg-hover',
      '--dsw-alias-hovercard-bg',
      '--dsw-alias-tooltip-bg',
      '--dsw-alias-toast-bg',
      '--dsw-alias-menu-group-header-fill',
      '--dsw-alias-file-diff-added-bg',
      '--dsw-alias-file-diff-added-gutter',
      '--dsw-alias-file-diff-deleted-bg',
      '--dsw-alias-file-diff-deleted-gutter',
      '--dsw-alias-state-business-tertiary',
      '--dsw-alias-state-success-tertiary',
      '--dsw-alias-state-warn-tertiary',
      '--dsw-alias-illustration-background',
      '--dsh-panel-elevated-surface-bg',
    ]

    for (const family of BUILTIN_THEME_FAMILIES) {
      if (family.id === 'deepseek') continue
      for (const mode of ['light', 'dark'] as const) {
        const derived = deriveThemeTokens(family[mode], mode)
        for (const token of requiredTokens) {
          expect(derived[token], `${family.id} ${mode} ${token}`).toBeTruthy()
        }
        expect(derived['--dsh-panel-elevated-surface-bg']).toBe(derived['--dsh-panel-elevated-bg'])
      }
    }

    const codex = BUILTIN_THEME_FAMILIES.find(item => item.id === 'codex')!
    const codexDark = deriveThemeTokens(codex.dark, 'dark')
    const codexLight = deriveThemeTokens(codex.light, 'light')
    expect(codexDark['--dsw-alias-card-fill']).toBe('#1a1a1f')
    expect(codexDark['--dsw-alias-hovercard-bg']).toBe('#1f1f24')
    expect(codexDark['--dsh-panel-elevated-surface-bg']).toBe(codexDark['--dsh-panel-elevated-bg'])
    expect(codexLight['--dsw-alias-card-fill']).toBe('#fafafa')
    expect(codexLight['--dsw-alias-button-floating-hover']).toBe('#f3f3f5')

    const claude = BUILTIN_THEME_FAMILIES.find(item => item.id === 'claude')!
    const claudeDark = deriveThemeTokens(claude.dark, 'dark')
    expect(claudeDark['--dsw-alias-card-fill']).toBe('#2b2925')
    expect(claudeDark['--dsw-alias-tooltip-bg']).toBe('#2f2d29')
    expect(claudeDark['--dsh-panel-elevated-surface-bg']).toBe('#32302b')

    const contrast = BUILTIN_THEME_FAMILIES.find(item => item.id === 'contrast')!
    for (const mode of ['light', 'dark'] as const) {
      const derived = deriveThemeTokens(contrast[mode], mode)
      for (const neutralToken of ['--dsw-alias-card-fill', '--dsw-alias-settings-card-fill', '--dsh-codeblock-bg', '--dsh-panel-elevated-surface-bg']) {
        const hex = derived[neutralToken]!
        expect(hex, `contrast ${mode} ${neutralToken}`).toMatch(/^#[0-9a-f]{6}$/)
        expect(hex.slice(1, 3)).toBe(hex.slice(3, 5))
        expect(hex.slice(3, 5)).toBe(hex.slice(5, 7))
      }
    }
  })

  it('projects lifted translucent embedded cards, buttons, codeblocks, diffs, and floating surfaces while protecting menu contracts', () => {
    const parseMixedHexLuminance = (expr: string): number => {
      const match = /#([0-9a-f]{6})/i.exec(expr)
      expect(match, expr).not.toBeNull()
      const hex = match![1]!
      return Number.parseInt(hex.slice(0, 2), 16) + Number.parseInt(hex.slice(2, 4), 16) + Number.parseInt(hex.slice(4, 6), 16)
    }

    const translucentTokens = [
      '--dsh-panel-elevated-surface-bg',
      '--dsw-alias-card-fill',
      '--dsw-alias-card-fill-hover',
      '--dsw-alias-settings-card-fill',
      '--dsw-alias-bg-layer-3',
      '--dsw-alias-bg-module-platform',
      '--dsw-alias-button-elevated-fill',
      '--dsw-alias-button-floating-fill',
      '--dsh-codeblock-bg',
      '--dsh-codeblock-header-bg',
      '--dsh-viewpill-track-bg',
      '--dsh-viewpill-active-bg',
      '--dsw-specific-input-major',
      '--dsw-specific-selector',
      '--dsw-specific-sidebar-nav-item-active',
      '--dsw-alias-file-diff-added-bg',
      '--dsw-alias-file-diff-deleted-bg',
      '--dsw-alias-state-success-tertiary',
      '--dsw-alias-state-warn-tertiary',
      '--dsw-alias-illustration-background',
    ]

    for (const backdrop of ['acrylic', 'crystal', 'gradient', 'wallpaper'] as const) {
      const dark = computeOpticalMaterial({ backdrop, mode: 'dark', glassOpacity: 40 })
      expect(dark['--dsh-panel-elevated-bg']).toBeUndefined()
      expect(dark['--dsw-alias-bg-overlay']).toBeUndefined()
      expect(dark['--dsw-alias-turn-trigger-bg']).toBeUndefined()
      for (const token of translucentTokens) {
        expect(dark[token], `${backdrop} dark ${token}`).toMatch(/^(color-mix\(|rgba\()/)
      }
      // Keep the existing minimum brightness for lifted dark cards, above the solid #212123 fill.
      expect(parseMixedHexLuminance(dark['--dsw-alias-card-fill']!)).toBeGreaterThan(31 + 34 + 41)

      const light = computeOpticalMaterial({ backdrop, mode: 'light', glassOpacity: 40 })
      expect(light['--dsw-alias-turn-trigger-bg']).toMatch(/^color-mix\(/)
      for (const token of translucentTokens) {
        expect(light[token], `${backdrop} light ${token}`).toMatch(/^(color-mix\(|rgba\()/)
      }
    }

    const transparentDark = computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'dark', glassOpacity: 40, transparent: true })
    expect(transparentDark['--dsh-viewpill-active-bg']).toBe('rgba(255, 255, 255, 0.16)')
    expect(transparentDark['--dsw-alias-card-fill']).toMatch(/^color-mix\(/)
    expect(parseMixedHexLuminance(transparentDark['--dsw-alias-card-fill']!)).toBeGreaterThan(31 + 34 + 41)

    // Non-DeepSeek derived families project translucent business washes, preserve menu group hue, and converge to 100% solid at 100% glass.
    const celadon = BUILTIN_THEME_FAMILIES.find(item => item.id === 'celadon')!
    const celadonDarkBase = deriveThemeTokens(celadon.dark, 'dark')
    const celadonDarkGlass = computeOpticalMaterial({
      backdrop: 'acrylic',
      mode: 'dark',
      skin: celadon.skin ?? 'default',
      glassOpacity: 40,
      baseTokens: celadonDarkBase,
    })
    expect(celadonDarkGlass['--dsw-alias-state-business-tertiary']).toMatch(/^color-mix\(/)
    expect(celadonDarkGlass['--dsw-alias-menu-group-header-fill']).toContain(celadonDarkBase['--dsh-panel-elevated-bg']!)
    expect(celadonDarkGlass['--dsh-panel-elevated-surface-bg']).toContain('color-mix(')
    expect(celadonDarkGlass['--dsh-panel-elevated-bg']).toBeUndefined()

    const celadonDarkOpaque = computeOpticalMaterial({
      backdrop: 'acrylic',
      mode: 'dark',
      skin: celadon.skin ?? 'default',
      glassOpacity: 100,
      baseTokens: celadonDarkBase,
    })
    expect(celadonDarkOpaque['--dsh-panel-elevated-surface-bg']).toBe(celadonDarkBase['--dsh-panel-elevated-bg'])
    expect(celadonDarkOpaque['--dsw-alias-card-fill']).toBe(celadonDarkBase['--dsw-alias-card-fill'])
    expect(celadonDarkOpaque['--dsh-codeblock-bg']).toBe(celadonDarkBase['--dsh-codeblock-bg'])

    // Solid, minimal, and Codex flatChrome never emit translucent surface overrides.
    for (const input of [
      { backdrop: 'solid' as const, mode: 'dark' as const, glassOpacity: 40, baseTokens: celadonDarkBase },
      { backdrop: 'acrylic' as const, mode: 'dark' as const, glassOpacity: 40, minimal: true, baseTokens: celadonDarkBase },
      { backdrop: 'crystal' as const, mode: 'dark' as const, skin: 'codex' as const, glassOpacity: 40 },
    ]) {
      const flat = computeOpticalMaterial(input)
      expect(flat['--dsh-panel-elevated-surface-bg']).toBeUndefined()
      expect(flat['--dsw-alias-card-fill']).toBeUndefined()
      expect(flat['--dsh-codeblock-bg']).toBeUndefined()
    }

    const materialCss = readFileSync(
      fileURLToPath(new URL('../src/styles/material.css', import.meta.url)),
      'utf8',
    )
    expect(materialCss).toContain('--dsh-panel-elevated-surface-bg: var(--dsh-panel-elevated-bg);')
    expect(materialCss).toContain('--dsh-modal-panel-bg: var(--dsh-panel-bg);')
    expect(materialCss).toContain('--dsh-modal-mask-bg: var(--dsw-alias-bg-mask-1);')
    expect(materialCss).not.toMatch(/--dsw-specific-menu\s*:/)
    expect(materialCss).not.toMatch(/--dsw-menu-surface-fill\s*:/)
    expect(materialCss).not.toMatch(/--dsw-menu-backdrop-filter\s*:/)
  })

  it('unifies active top tabs with the workspace surface across optical and derived themes while keeping dock tabs and sidebar selection decoupled', () => {
    const expectedTabRim = 'inset 0 0 0 0.5px var(--dsh-workspace-surface-border, var(--dsw-alias-border-l1))'
    for (const backdrop of ['gradient', 'wallpaper', 'acrylic', 'crystal'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        const tokens = computeOpticalMaterial({ backdrop, mode, glassOpacity: 40 })
        expect(tokens['--dsh-chrome-tab-active-bg'], `${backdrop}/${mode} tab === surface`).toBe(
          tokens['--dsh-workspace-surface-bg'],
        )
        expect(tokens['--dsh-chrome-tab-active-shadow']).toBe(expectedTabRim)
        expect(tokens['--dsh-dock-tab-active-shadow'], `${backdrop}/${mode} tab hairline`).toMatch(
          /^0 0 0 0\.5px var\(--dsh-workspace-surface-border\), /,
        )
        if (mode === 'dark') {
          expect(tokens['--dsh-viewpill-active-bg'], `${backdrop}/dark viewpill stays lifted`).toMatch(
            /^rgba\(255,\s*255,\s*255,\s*0\./,
          )
        }
      }
    }
    for (const mode of ['light', 'dark'] as const) {
      const transparent = computeOpticalMaterial({ backdrop: 'wallpaper', mode, glassOpacity: 40, transparent: true })
      expect(transparent['--dsh-workspace-surface-bg']).toBe('transparent')
      expect(transparent['--dsh-chrome-tab-active-bg']).toBe('transparent')
      expect(transparent['--dsh-chrome-tab-active-shadow']).toBe(expectedTabRim)
      expect(transparent['--dsh-chrome-tab-hover-bg']).toBe(transparent['--dsw-alias-interactive-bg-hover'])
      expect(transparent['--dsh-dock-tab-active-shadow']).toMatch(
        /^0 0 0 0\.5px var\(--dsh-workspace-surface-border\), /,
      )
    }

    const lightDerive = deriveThemeTokens(LIGHT, 'light')
    const darkDerive = deriveThemeTokens(DARK, 'dark')
    expect(lightDerive['--dsh-chrome-tab-active-bg']).toBe(lightDerive['--dsh-workspace-surface-bg'])
    expect(darkDerive['--dsh-chrome-tab-active-bg']).toBe(darkDerive['--dsh-workspace-surface-bg'])
    const customSurface = deriveThemeTokens({ ...DARK, overrides: { '--dsh-workspace-surface-bg': '#1b202a' } }, 'dark')
    expect(customSurface['--dsh-chrome-tab-active-bg']).toBe('#1b202a')
    expect(darkDerive['--dsh-viewpill-active-bg']).not.toBe(darkDerive['--dsh-workspace-surface-bg'])
    expect(lightDerive['--dsh-chrome-tab-active-shadow']).toBe(expectedTabRim)
    expect(darkDerive['--dsh-chrome-tab-active-shadow']).toBe(expectedTabRim)
    expect(lightDerive['--dsh-chrome-tab-active-shadow']).not.toContain('inset 0 1px 0')
    expect(darkDerive['--dsh-chrome-tab-active-shadow']).not.toContain('inset 0 1px 0')
    expect(darkDerive['--dsh-viewpill-active-shadow']).toBe('0 1px 2px rgb(0 0 0 / 0.12)')
    expect(darkDerive['--dsh-sidebar-row-selected-border']).toBe('transparent')
    expect(darkDerive['--dsh-sidebar-row-selected-shadow']).toBe('none')
    expect(lightDerive['--dsh-sidebar-row-selected-border']).toBe('transparent')
    expect(lightDerive['--dsh-sidebar-row-selected-shadow']).toBe('none')
  })

  it('keeps composer focus elevation restrained with layered floating shadows across solid, base, derived, and glass modes', () => {
    const platformCss = readFileSync(
      fileURLToPath(new URL('../src/styles/design-platform.css', import.meta.url)),
      'utf8',
    )
    const minimalCss = readFileSync(
      fileURLToPath(new URL('../src/styles/minimal.css', import.meta.url)),
      'utf8',
    )
    const focusShadowBlocks = [...platformCss.matchAll(/--dsh-composer-focus-shadow:[\s\S]*?;/g)].map(m => m[0])
    expect(focusShadowBlocks.length).toBe(4)
    for (const block of focusShadowBlocks) {
      expect(block).not.toContain('--dsw-alias-state-business-primary')
      expect(block).not.toContain('rgba(37, 99, 235')
      expect(block).not.toContain('rgba(102, 163, 255')
      expect(block).toMatch(/0\s+\d+px\s+\d+px\s+-\d+px/)
    }

    expect(minimalCss).not.toMatch(/\[data-composer-card\]:focus-within[\s\S]*?--dsw-alias-state-business-primary/)
    expect(minimalCss).toMatch(/\[data-dsh-sidebar\]\s+\[role='treeitem'\]\[aria-selected='true'\]\s*\{[^}]*outline:\s*1px solid var\(--dsw-alias-border-l2/)

    const rowShadowBlocks = [...platformCss.matchAll(/--dsh-sidebar-row-selected-shadow:[\s\S]*?;/g)].map(m => m[0])
    expect(rowShadowBlocks.length).toBe(4)
    for (const block of rowShadowBlocks) {
      expect(block).toBe('--dsh-sidebar-row-selected-shadow: none;')
    }
    const rowBorderBlocks = [...platformCss.matchAll(/--dsh-sidebar-row-selected-border:[\s\S]*?;/g)].map(m => m[0])
    expect(rowBorderBlocks.length).toBe(4)
    for (const block of rowBorderBlocks) {
      expect(block).toBe('--dsh-sidebar-row-selected-border: transparent;')
    }

    const lightDerive = deriveThemeTokens(LIGHT, 'light')
    const darkDerive = deriveThemeTokens(DARK, 'dark')
    expect(lightDerive['--dsh-composer-shadow']).toMatch(/^0 0 0 1px /)
    expect(lightDerive['--dsh-composer-hover-shadow']).toMatch(/^0 0 0 1px /)
    expect(lightDerive['--dsh-composer-focus-shadow']).toMatch(/^0 0 0 1px /)
    expect(lightDerive['--dsh-composer-border']).toBe(lightDerive['--dsw-alias-border-l1'])
    expect(lightDerive['--dsh-composer-inner-light']).toBe('inset 0 0 12px 1px rgba(255, 255, 255, 0.28)')
    expect(lightDerive['--dsh-composer-focus-shadow']).toContain('0 22px 46px -12px')
    expect(darkDerive['--dsh-composer-focus-shadow']).toContain('0 22px 48px -14px')
    expect(darkDerive['--dsh-composer-focus-inner-light']).toContain('inset 0 1px 0')
    expect(darkDerive['--dsh-composer-inner-light']).toContain('inset 0 0 12px 1px rgba(255, 255, 255, 0.25)')

    const lightGlass = computeOpticalMaterial({ backdrop: 'acrylic', mode: 'light', glassOpacity: 40 })
    const darkGlass = computeOpticalMaterial({ backdrop: 'acrylic', mode: 'dark', glassOpacity: 40 })
    expect(lightGlass['--dsh-composer-shadow']).toMatch(/^0 0 0 1px /)
    expect(lightGlass['--dsh-composer-hover-shadow']).toMatch(/^0 0 0 1px /)
    expect(lightGlass['--dsh-composer-focus-shadow']).toMatch(/^0 0 0 1px /)
    expect(lightGlass['--dsh-composer-inner-light']).toBe('inset 0 0 12px 1px rgba(255, 255, 255, 0.28)')
    expect(lightGlass['--dsh-composer-focus-shadow']).toContain('0 22px 46px -12px')
    expect(darkGlass['--dsh-composer-focus-shadow']).toContain('0 24px 52px -12px')
    expect(darkGlass['--dsh-composer-inner-light']).toContain('inset 0 0 12px 1px rgba(255, 255, 255, 0.25)')

    // Base & Solid Light use a crisp 1px neutral rim so white composers stay clearly framed on white canvases,
    // while Base Dark explicitly overrides --dsh-composer-border so it never inherits light dark-ink strokes.
    const restShadowBlocks = [...platformCss.matchAll(/--dsh-composer-shadow:[\s\S]*?;/g)].map(m => m[0])
    expect(restShadowBlocks.length).toBe(4)
    expect(restShadowBlocks[0]).toMatch(/0 0 0 1px var\(--dsh-composer-border/)
    expect(restShadowBlocks[2]).toMatch(/0 0 0 1px rgba\(0, 0, 0, 0\.055\)/)
    const composerBorderBlocks = [...platformCss.matchAll(/--dsh-composer-border:\s*[^;]+;/g)].map(m => m[0])
    expect(composerBorderBlocks.length).toBe(4)

    // Built-in Codex & Claude skins carry Slot 1 rims in their composer shadow tokens
    // (1px in light for crisp light-on-light separation, 0.5px -> 1px in dark)
    // so skins.css does not need redundant border/box-shadow overrides that break hover elevation.
    for (const familyId of ['codex', 'claude'] as const) {
      const family = BUILTIN_THEME_FAMILIES.find(item => item.id === familyId)!
      for (const mode of ['light', 'dark'] as const) {
        const derived = deriveThemeTokens(family[mode], mode)
        const restRim = mode === 'light' ? /^0 0 0 1px / : /^0 0 0 0\.5px /
        expect(derived['--dsh-composer-shadow'], `${familyId}/${mode} rest rim`).toMatch(restRim)
        expect(derived['--dsh-composer-hover-shadow'], `${familyId}/${mode} hover rim`).toMatch(restRim)
        expect(derived['--dsh-composer-focus-shadow'], `${familyId}/${mode} focus rim`).toMatch(/^0 0 0 1px /)
      }
    }

    const skinsCss = readFileSync(
      fileURLToPath(new URL('../src/styles/skins.css', import.meta.url)),
      'utf8',
    )
    for (const skin of ['codex', 'claude'] as const) {
      const composerRule = skinsCss.match(new RegExp(`html\\[data-dsh-skin='${skin}'\\]\\s+\\[data-dsh-composer\\]\\s*\\{([^}]*)\\}`))
      expect(composerRule, `${skin} composer rule`).not.toBeNull()
      expect(composerRule![1]).not.toMatch(/\bborder\s*:/)
      expect(composerRule![1]).not.toMatch(/\bbox-shadow\s*:/)
    }
  })

  it('publishes SSOT desktop chrome geometry tokens, isolates DeepSeek solid rules, and derives family-matched L0/gradient tokens', () => {
    const baseCss = readFileSync(
      fileURLToPath(new URL('../src/styles/base.css', import.meta.url)),
      'utf8',
    )
    expect(baseCss).toContain('--dsh-desktop-topbar-height: 40px;')
    expect(baseCss).toContain('--dsh-sidebar-top-control-size: 28px;')
    expect(baseCss).toContain('--dsh-sidebar-top-control-gap: 6px;')

    const platformCss = readFileSync(
      fileURLToPath(new URL('../src/styles/design-platform.css', import.meta.url)),
      'utf8',
    )
    expect(platformCss).toContain("html[data-dsh-backdrop='solid'][data-dsh-theme='deepseek']:not([data-dsh-skin]) body")
    expect(platformCss).toContain("html[data-dsh-backdrop='solid'][data-dsh-theme='deepseek']:not([data-dsh-skin]) body[data-ds-dark-theme]")
    expect(platformCss).not.toMatch(/html\[data-dsh-backdrop='solid'\]:not\(\[data-dsh-skin\]\)/)
    const topbarPatternDecls = [...platformCss.matchAll(/--dsh-chrome-topbar-pattern:[\s\S]*?;/g)].map(m => m[0])
    expect(topbarPatternDecls.length).toBe(2)
    for (const decl of topbarPatternDecls) {
      expect(decl).not.toContain('rgba(255, 255, 255, 0.72)')
      expect(decl).not.toContain('radial-gradient(')
      expect(decl).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    }
    expect(platformCss).not.toContain('rgb(122 155 240')
    expect(platformCss).not.toContain('rgb(143 137 184')

    const materialCss = readFileSync(
      fileURLToPath(new URL('../src/styles/material.css', import.meta.url)),
      'utf8',
    )
    const paintedBlocks = [...materialCss.matchAll(/html\[data-dsh-theme\]\[data-dsh-backdrop='(?:gradient|wallpaper)'\][^{]* body\s*\{([^}]*)\}/g)]
    expect(paintedBlocks.length).toBeGreaterThanOrEqual(2)
    for (const [, block] of paintedBlocks) {
      expect(block).not.toContain('--dsh-chrome-topbar-bg')
      expect(block).not.toContain('--dsh-sidebar-bg')
    }
    expect(materialCss).toContain('--dsh-workspace-surface-blur: var(--dsh-gradient-frost, none);')
    expect(materialCss).toContain('--dsh-chrome-tab-active-blur: var(--dsh-workspace-surface-blur, none);')
    expect(materialCss).toContain('--dsh-chrome-tab-active-bg: transparent;')
    expect(materialCss).not.toContain('rgba(122, 155, 240')
    expect(materialCss).not.toContain('rgba(143, 137, 184')

    const skinsCss = readFileSync(
      fileURLToPath(new URL('../src/styles/skins.css', import.meta.url)),
      'utf8',
    )
    expect(skinsCss).not.toMatch(/html\[data-dsh-skin='(?:codex|claude)'\]\s+\[data-dsh-frame\](?::not\(\[data-desktop-tabs\]\)|\[data-desktop-tabs\])\s+\[data-dsh-sidebar\]/)

    // Every non-DeepSeek built-in family derives all seven ambient gradient stops and resets topbar pattern.
    const gradientKeys = [
      '--dsw-specific-gradient-start',
      '--dsw-specific-gradient-end',
      '--dsw-specific-gradient-1',
      '--dsw-specific-gradient-2',
      '--dsw-specific-gradient-3',
      '--dsw-specific-gradient-4',
      '--dsw-specific-gradient-5',
    ] as const
    for (const family of BUILTIN_THEME_FAMILIES) {
      if (family.id === 'deepseek') continue
      for (const mode of ['light', 'dark'] as const) {
        const derived = deriveThemeTokens(family[mode], mode)
        for (const key of gradientKeys) {
          expect(derived[key], `${family.id}/${mode} ${key}`).toMatch(/^#[0-9a-f]{6}$/)
        }
        expect(derived['--dsh-chrome-topbar-pattern'], `${family.id}/${mode} pattern`).toBe('none')
      }
    }

    const amber = BUILTIN_THEME_FAMILIES.find(item => item.id === 'amber')!
    const celadon = BUILTIN_THEME_FAMILIES.find(item => item.id === 'celadon')!
    const amberLight = deriveThemeTokens(amber.light, 'light')
    const celadonLight = deriveThemeTokens(celadon.light, 'light')
    expect(amberLight['--dsw-specific-gradient-1']).not.toBe(celadonLight['--dsw-specific-gradient-1'])

    // Painted backdrops (gradient / wallpaper) tint L0 chrome with the active family's frame/sidebar color.
    const amberGradient = computeOpticalMaterial({
      backdrop: 'gradient',
      mode: 'light',
      glassOpacity: 40,
      baseTokens: amberLight,
    })
    const celadonGradient = computeOpticalMaterial({
      backdrop: 'gradient',
      mode: 'light',
      glassOpacity: 40,
      baseTokens: celadonLight,
    })
    expect(amberGradient['--dsh-chrome-topbar-bg']).toBe(`color-mix(in srgb, ${amberLight['--dsh-chrome-topbar-bg']} 15%, transparent)`)
    expect(celadonGradient['--dsh-chrome-topbar-bg']).toBe(`color-mix(in srgb, ${celadonLight['--dsh-chrome-topbar-bg']} 15%, transparent)`)
    expect(amberGradient['--dsh-chrome-topbar-bg']).not.toBe(celadonGradient['--dsh-chrome-topbar-bg'])
    expect(amberGradient['--dsh-sidebar-bg']).toBe(`color-mix(in srgb, ${amberLight['--dsh-sidebar-bg']} 15%, transparent)`)
    expect(amberGradient['--dsw-specific-sidebar-fill']).toBe(`color-mix(in srgb, ${amberLight['--dsh-sidebar-bg']} 15%, transparent)`)

    // Full-transparent wallpaper keeps transparent L0 chrome bars, while native acrylic/crystal preserve restrained theme-tinted L0 identity.
    const transparentWallpaper = computeOpticalMaterial({
      backdrop: 'wallpaper',
      mode: 'light',
      glassOpacity: 40,
      transparent: true,
      baseTokens: amberLight,
    })
    expect(transparentWallpaper['--dsh-chrome-topbar-bg']).toBe('transparent')
    expect(transparentWallpaper['--dsh-sidebar-bg']).toBe('transparent')
    expect(transparentWallpaper['--dsw-specific-sidebar-fill']).toBe('transparent')

    const acrylicAmber = computeOpticalMaterial({
      backdrop: 'acrylic',
      mode: 'light',
      glassOpacity: 40,
      baseTokens: amberLight,
    })
    const acrylicCeladon = computeOpticalMaterial({
      backdrop: 'acrylic',
      mode: 'light',
      glassOpacity: 40,
      baseTokens: celadonLight,
    })
    expect(acrylicAmber['--dsh-chrome-topbar-bg']).toBe(`color-mix(in srgb, ${amberLight['--dsh-chrome-topbar-bg']} 26%, transparent)`)
    expect(acrylicAmber['--dsh-sidebar-bg']).toBe(`color-mix(in srgb, ${amberLight['--dsh-sidebar-bg']} 26%, transparent)`)
    expect(acrylicAmber['--dsw-specific-sidebar-fill']).toBe(`color-mix(in srgb, ${amberLight['--dsh-sidebar-bg']} 26%, transparent)`)
    expect(acrylicAmber['--dsh-chrome-topbar-bg']).not.toBe(acrylicCeladon['--dsh-chrome-topbar-bg'])
  })

  it('preserves theme-distinct links, ink temperature, borders, shadows, and surfaces across gradient, acrylic, and crystal', () => {
    const families = ['deepseek', 'amber', 'celadon', 'violet', 'midnight', 'paper', 'claude', 'codex'] as const
    const byId = (id: (typeof families)[number]) => BUILTIN_THEME_FAMILIES.find(item => item.id === id)!

    for (const backdrop of ['gradient', 'acrylic', 'crystal'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        const amberBase = deriveThemeTokens(byId('amber')[mode], mode)
        const celadonBase = deriveThemeTokens(byId('celadon')[mode], mode)
        const claudeBase = deriveThemeTokens(byId('claude')[mode], mode)

        const amberMat = computeOpticalMaterial({ backdrop, mode, glassOpacity: 40, baseTokens: amberBase })
        const celadonMat = computeOpticalMaterial({ backdrop, mode, glassOpacity: 40, baseTokens: celadonBase })
        const claudeMat = computeOpticalMaterial({ backdrop, mode, glassOpacity: 40, baseTokens: claudeBase })

        // Never overwrite non-DeepSeek theme links with hardcoded DeepSeek blue.
        for (const [name, mat] of [['amber', amberMat], ['celadon', celadonMat], ['claude', claudeMat]] as const) {
          expect(mat['--dsw-alias-link'], `${backdrop}/${mode}/${name} link`).not.toBe('#93c5ff')
          expect(mat['--dsw-alias-link'], `${backdrop}/${mode}/${name} link`).not.toBe('#1557f0')
        }
        expect(amberMat['--dsw-alias-link']).not.toBe(celadonMat['--dsw-alias-link'])
        expect(amberMat['--dsw-alias-link']).not.toBe(claudeMat['--dsw-alias-link'])

        // Preserve distinct ink, border, L0 chrome, L2 workspace, rail, and codeblock header tones per family.
        expect(amberMat['--dsw-alias-label-primary']).not.toBe(celadonMat['--dsw-alias-label-primary'])
        expect(amberMat['--dsw-alias-border-l2']).not.toBe(celadonMat['--dsw-alias-border-l2'])
        expect(amberMat['--dsh-chrome-topbar-bg']).not.toBe(celadonMat['--dsh-chrome-topbar-bg'])
        expect(amberMat['--dsh-workspace-surface-bg']).not.toBe(celadonMat['--dsh-workspace-surface-bg'])
        expect(amberMat['--dsh-panel-rail-bg']).not.toBe(celadonMat['--dsh-panel-rail-bg'])
        expect(amberMat['--dsh-panel-subtle-bg']).not.toBe(celadonMat['--dsh-panel-subtle-bg'])
        expect(amberMat['--dsh-viewpill-track-bg']).not.toBe(celadonMat['--dsh-viewpill-track-bg'])
        expect(amberMat['--dsh-codeblock-header-bg']).not.toBe(celadonMat['--dsh-codeblock-header-bg'])

        if (mode === 'dark') {
          expect(amberMat['--dsh-sidebar-row-selected-bg']).toMatch(/^rgba\(/)
          expect(amberMat['--dsh-viewpill-active-bg']).toMatch(/^color-mix\(/)
          expect(amberMat['--dsh-sidebar-row-selected-bg']).not.toBe(celadonMat['--dsh-sidebar-row-selected-bg'])
          expect(amberMat['--dsh-viewpill-active-bg']).not.toBe(celadonMat['--dsh-viewpill-active-bg'])
        }
      }
    }

    // Every built-in family produces a distinct surface/link signature at default glassOpacity=40 in gradient mode.
    for (const mode of ['light', 'dark'] as const) {
      const signatures = new Set<string>()
      for (const id of families) {
        const family = byId(id)
        const baseTokens = id === 'deepseek' ? undefined : deriveThemeTokens(family[mode], mode)
        const mat = computeOpticalMaterial({
          backdrop: 'gradient',
          mode,
          skin: family.skin ?? 'default',
          glassOpacity: 40,
          ...(baseTokens ? { baseTokens } : {}),
        })
        const effectiveTopbar = mat['--dsh-chrome-topbar-bg'] ?? baseTokens?.['--dsh-chrome-topbar-bg'] ?? 'css-deepseek'
        const effectiveSurface = mat['--dsh-workspace-surface-bg'] ?? baseTokens?.['--dsh-workspace-surface-bg'] ?? 'css-deepseek'
        const effectiveLink = mat['--dsw-alias-link'] ?? baseTokens?.['--dsw-alias-link'] ?? 'css-deepseek'
        signatures.add(`${effectiveTopbar}|${effectiveSurface}|${effectiveLink}`)
      }
      expect(signatures.size, `${mode} distinct built-in signatures`).toBe(families.length)
    }

    // At glassOpacity=100 under gradient/acrylic/crystal, vibrancy overrides turn off completely.
    const amberDark = deriveThemeTokens(byId('amber').dark, 'dark')
    for (const backdrop of ['gradient', 'acrylic', 'crystal'] as const) {
      const solid100 = computeOpticalMaterial({ backdrop, mode: 'dark', glassOpacity: 100, baseTokens: amberDark })
      expect(solid100['--dsw-alias-link'], `${backdrop}@100 link`).toBeUndefined()
      expect(solid100['--dsw-alias-label-primary'], `${backdrop}@100 label`).toBeUndefined()
      expect(solid100['--dsw-alias-border-l2'], `${backdrop}@100 border`).toBeUndefined()
      expect(solid100['--dsh-panel-rail-bg'], `${backdrop}@100 rail`).toBe(amberDark['--dsh-panel-rail-bg'])
      expect(solid100['--dsh-codeblock-header-bg'], `${backdrop}@100 codeblock header`).toBe(amberDark['--dsh-codeblock-header-bg'])
    }
  })

  it('calibrates light-mode --dsh-wallpaper-veil and text contrast over worst-case dark wallpapers', () => {
    const parseColorMix = (value: string): { hex: string; pct: number } => {
      const m = /^color-mix\(in srgb,\s*(#[0-9a-f]{6})\s+(\d+)%,\s*transparent\)$/i.exec(value.trim())
      if (!m) throw new Error(`Expected color-mix, got: ${value}`)
      return { hex: m[1]!, pct: Number(m[2]) }
    }
    const hexToRgb = (hex: string): [number, number, number] => [
      Number.parseInt(hex.slice(1, 3), 16),
      Number.parseInt(hex.slice(3, 5), 16),
      Number.parseInt(hex.slice(5, 7), 16),
    ]
    const rgbToHex = ([r, g, b]: readonly [number, number, number]): string =>
      `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`
    const compositeMixedOver = (mixedColor: string, bgHex: string): string => {
      const { hex, pct } = parseColorMix(mixedColor)
      const [fr, fg, fb] = hexToRgb(hex)
      const [br, bg, bb] = hexToRgb(bgHex)
      const a = pct / 100
      return rgbToHex([
        Math.round(br * (1 - a) + fr * a),
        Math.round(bg * (1 - a) + fg * a),
        Math.round(bb * (1 - a) + fb * a),
      ])
    }
    const blendRgbaOver = (fgRgba: string, bgHex: string): string => {
      const m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/.exec(fgRgba)
      if (!m) return fgRgba
      const [fr, fg, fb, a] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
      const [br, bg, bb] = hexToRgb(bgHex)
      return rgbToHex([
        Math.round(br * (1 - a) + fr * a),
        Math.round(bg * (1 - a) + fg * a),
        Math.round(bb * (1 - a) + fb * a),
      ])
    }

    const cases: Array<{ id: string; baseTokens?: Record<string, string>; expectedSurfaceHex: string }> = [
      { id: 'deepseek', expectedSurfaceHex: '#ffffff' },
    ]
    for (const familyId of ['amber', 'paper', 'celadon'] as const) {
      const family = BUILTIN_THEME_FAMILIES.find(item => item.id === familyId)!
      const baseTokens = deriveThemeTokens(family.light, 'light')
      cases.push({
        id: familyId,
        baseTokens,
        expectedSurfaceHex: baseTokens['--dsh-workspace-surface-bg']!,
      })
    }

    for (const { id, baseTokens, expectedSurfaceHex } of cases) {
      const tokens = computeOpticalMaterial({
        backdrop: 'wallpaper',
        mode: 'light',
        glassOpacity: 40,
        ...(baseTokens !== undefined ? { baseTokens } : {}),
      })
      expect(tokens['--dsh-wallpaper-veil'], `${id} veil`).toBe(`color-mix(in srgb, ${expectedSurfaceHex} 63%, transparent)`)
      const afterVeil = compositeMixedOver(tokens['--dsh-wallpaper-veil']!, '#000000')
      const compositedBg = compositeMixedOver(tokens['--dsh-workspace-surface-bg']!, afterVeil)

      expect(contrastRatio(blendRgbaOver(tokens['--dsw-alias-label-primary']!, compositedBg), compositedBg), `${id} primary`).toBeGreaterThanOrEqual(7.0)
      expect(contrastRatio(blendRgbaOver(tokens['--dsw-alias-label-secondary']!, compositedBg), compositedBg), `${id} secondary`).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(blendRgbaOver(tokens['--dsw-alias-label-tertiary']!, compositedBg), compositedBg), `${id} tertiary`).toBeGreaterThanOrEqual(3.2)
      expect(contrastRatio(blendRgbaOver(tokens['--dsw-alias-label-caption']!, compositedBg), compositedBg), `${id} caption`).toBeGreaterThanOrEqual(2.4)
      expect(contrastRatio(tokens['--dsw-alias-state-error-primary']!, compositedBg), `${id} errorPrimary`).toBeGreaterThanOrEqual(4.5)
    }

    // Dark wallpaper keeps the dark scrim; transparent wallpaper drops the veil; non-wallpaper backdrops omit it.
    const darkWallpaper = computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'dark', glassOpacity: 40 })
    expect(darkWallpaper['--dsh-wallpaper-veil']).toBe('rgba(0, 0, 0, 0.5)')

    const transparentLight = computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'light', glassOpacity: 40, transparent: true })
    expect(transparentLight['--dsh-wallpaper-veil']).toBe('transparent')

    for (const backdrop of ['solid', 'gradient', 'acrylic', 'crystal'] as const) {
      for (const mode of ['light', 'dark'] as const) {
        const other = computeOpticalMaterial({ backdrop, mode, glassOpacity: 40 })
        expect(other['--dsh-wallpaper-veil'], `${backdrop}/${mode} omits veil`).toBeUndefined()
      }
    }

    // Light wallpaper veil opacity scales monotonically across glassOpacity 0..100.
    let previousPct = 0
    for (let glassOpacity = 0; glassOpacity <= 100; glassOpacity += 1) {
      const mat = computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'light', glassOpacity })
      const { pct } = parseColorMix(mat['--dsh-wallpaper-veil']!)
      expect(pct).toBeGreaterThanOrEqual(previousPct)
      previousPct = pct
    }
    expect(parseColorMix(computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'light', glassOpacity: 0 })['--dsh-wallpaper-veil']!).pct).toBe(52)
    expect(parseColorMix(computeOpticalMaterial({ backdrop: 'wallpaper', mode: 'light', glassOpacity: 100 })['--dsh-wallpaper-veil']!).pct).toBe(80)
  })
})
