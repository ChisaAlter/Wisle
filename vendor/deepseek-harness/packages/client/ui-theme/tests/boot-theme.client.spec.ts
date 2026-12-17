// @vitest-environment jsdom
/** The theme bootstrap injection row and the resulting pre-plugin browser theme. */
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootThemeInjections, buildThemeBootPayload, injectBootTheme } from '../src/boot-theme.ts'
import { DEFAULT_THEME_SETTINGS, DEFAULT_WALLPAPER_SOURCES, type FontSizes, type ThemePreference } from '../src/theme-settings.ts'

const DARK_ATTRIBUTE = 'data-ds-dark-theme'

function mockSystemDark(matches: boolean): void {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches }) as MediaQueryList))
}

function executeBootstrap(preference?: ThemePreference, fontSizes?: FontSizes): void {
  for (const row of bootThemeInjections(preference, fontSizes)) {
    if (row.kind === 'script') runInNewContext(row.text, { document, matchMedia: globalThis.matchMedia })
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.style.removeProperty('color-scheme')
  document.documentElement.style.fontSize = ''
  delete document.documentElement.dataset.dsThemeSource
  document.documentElement.removeAttribute('data-dsh-skin')
  document.documentElement.removeAttribute('data-dsh-theme')
  document.documentElement.removeAttribute('data-dsh-backdrop')
  document.documentElement.removeAttribute('data-dsh-minimal')
  document.documentElement.removeAttribute('data-dsh-window-material')
  document.documentElement.removeAttribute('data-window-material-supported')
  document.body.removeAttribute(DARK_ATTRIBUTE)
  document.body.style.cssText = ''
  document.body.style.removeProperty('--dsh-content-font-size')
})

describe('theme bootstrap row', () => {
  it('colors the body with head CSS before applying body state', () => {
    mockSystemDark(false)
    const [head, body] = bootThemeInjections('dark')
    expect(head).toMatchObject({ kind: 'style' })
    expect(body).toMatchObject({ kind: 'script', placement: 'body' })
    if (head?.kind !== 'style') throw new Error('theme head bootstrap row is not a style')
    expect(head.text).toBe(':root{color-scheme:dark}body{background-color:#181a1f;--dsh-boot-bg:#181a1f}')
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(false)
    if (body?.kind !== 'script') throw new Error('theme body bootstrap row is not a script')
    runInNewContext(body.text, { document, matchMedia: globalThis.matchMedia })
    expect(document.documentElement.dataset.dsThemeSource).toBe('dark')
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(true)
  })

  it('lets durable light override a dark OS and clears stale dark state', () => {
    document.body.setAttribute(DARK_ATTRIBUTE, '')
    mockSystemDark(true)
    const [head] = bootThemeInjections('light')
    if (head?.kind !== 'style') throw new Error('theme head bootstrap row is not a style')
    expect(head.text).toBe(':root{color-scheme:light}body{background-color:#ffffff;--dsh-boot-bg:#ffffff}')
    executeBootstrap('light')
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(false)
  })

  it.each([
    [true, true],
    [false, false],
  ] as const)('resolves system=%s for the body palette', (matches, dark) => {
    mockSystemDark(matches)
    executeBootstrap('system')
    expect(document.documentElement.dataset.dsThemeSource).toBe('system')
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(dark)
  })

  it('uses a media query for the system canvas palette', () => {
    const [head] = bootThemeInjections('system')
    if (head?.kind !== 'style') throw new Error('theme head bootstrap row is not a style')
    expect(head.text).toBe(
      ':root{color-scheme:light}body{background-color:#ffffff;--dsh-boot-bg:#ffffff}'
      + '@media(prefers-color-scheme:dark){:root{color-scheme:dark}body{background-color:#181a1f;--dsh-boot-bg:#181a1f}}',
    )
  })

  it('carries the Codex skin and canvas into the bootstrap and clears it for the default family', () => {
    const payload = buildThemeBootPayload({
      ...DEFAULT_THEME_SETTINGS,
      activeLightThemeId: 'codex',
      activeDarkThemeId: 'codex',
    })
    expect(payload.lightSkin).toBe('codex')
    expect(payload.darkSkin).toBe('codex')
    expect(payload.lightThemeId).toBe('codex')
    expect(payload.darkThemeId).toBe('codex')
    expect(payload.lightBackground).toBe('#ffffff')
    expect(payload.darkBackground).toBe('#131316')
    const [head, body] = bootThemeInjections(payload)
    if (head?.kind !== 'style') throw new Error('theme head bootstrap row is not a style')
    expect(head.text).toContain('body{background-color:#ffffff')
    if (body?.kind !== 'script') throw new Error('theme body bootstrap row is not a script')
    runInNewContext(body.text, { document, matchMedia: globalThis.matchMedia })
    expect(document.documentElement.getAttribute('data-dsh-skin')).toBe('codex')
    expect(document.documentElement.getAttribute('data-dsh-theme')).toBe('codex')
  })

  it('defaults to system and falls back to light when matchMedia is unavailable', () => {
    vi.stubGlobal('matchMedia', undefined)
    executeBootstrap()
    expect(document.body.hasAttribute(DARK_ATTRIBUTE)).toBe(false)
  })
  it('writes the durable content font size and defaults it to 14px', () => {
    mockSystemDark(false)
    executeBootstrap('light', { text: 22, code: 15, terminal: 18 })
    expect(document.body.style.getPropertyValue('--dsh-content-font-size')).toBe('22px')
    expect(document.body.style.getPropertyValue('--dsh-code-font-size')).toBe('15px')
    expect(document.body.style.getPropertyValue('--dsh-terminal-font-size')).toBe('18px')
    executeBootstrap('light')
    expect(document.body.style.getPropertyValue('--dsh-content-font-size')).toBe('14px')
    expect(document.body.style.getPropertyValue('--dsh-code-font-size')).toBe('13px')
    expect(document.body.style.getPropertyValue('--dsh-terminal-font-size')).toBe('13px')
  })

  it('writes normalized durable font lists and leaves empty lists unset', () => {
    mockSystemDark(false)
    const [, body] = bootThemeInjections('light', undefined, { text: 'Inter', code: '', terminal: 'MesloLGS NF</script>, monospace' })
    if (body?.kind !== 'script') throw new Error('theme body bootstrap row is not a script')
    expect(body.text).not.toContain('<')
    runInNewContext(body.text, { document, matchMedia: globalThis.matchMedia })
    expect(document.body.style.getPropertyValue('--dsh-font-family-text')).toBe('"Inter"')
    expect(document.body.style.getPropertyValue('--dsh-font-family-code')).toBe('')
    expect(document.body.style.getPropertyValue('--dsh-font-family-terminal')).toBe('"MesloLGS NF/script", monospace')
  })

  it('appends the script to a body-less fragment', () => {
    const html = injectBootTheme('<main>loading</main>', 'dark')
    expect(html.startsWith('<main>loading</main><script>')).toBe(true)
  })

  it('embeds derived tokens for a non-DeepSeek half and writes them before React', () => {
    mockSystemDark(false)
    const payload = buildThemeBootPayload({
      ...DEFAULT_THEME_SETTINGS,
      preference: 'light',
      fontSize: 14,
      activeLightThemeId: 'celadon',
      activeDarkThemeId: 'deepseek',
      customThemes: [],
      glassOpacity: 70,
      terminalOpacity: 75,
      transparentTheme: false,
      sidebarMaskHidden: false,
      wallpaperImage: '',
      wallpaperBlur: 0,
      wallpaperPixelate: 0,
      backgroundEffect: 'none',
      backgroundEffectColors: [],
      backgroundEffectSpeed: 100,
      backgroundEffectCount: 5,
      backgroundEffectPreset: 'default',
      backgroundEffectVariant: 'orbs',
      cursorEffectEnabled: false,
      cursorEffect: 'trail',
      cursorEffectColors: [],
      cursorEffectSpeed: 100,
      cursorEffectSize: 100,
      cursorEffectPreset: 'default',
      metallicPaintEnabled: true,
      wallpaperBingEnabled: false,
      wallpaperCatalogUrls: [],
      wallpaperSources: DEFAULT_WALLPAPER_SOURCES,
      wallpaperFavorites: [],
      fontFamilySans: '',
      fontFamilyCode: '',
      fontSizeInterface: 18,
      fontSizeCode: 13,
      fontFamilyComposer: '',
      fontFamilyTerminal: '',
    })
    expect(payload.lightTokens['--dsw-alias-bg-base']).toBe('#f3faf7')
    expect(payload.darkTokens).toEqual({})
    const html = injectBootTheme(
      '<html><body><div id="root"></div></body></html>',
      payload,
    )
    const source = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1]
    if (source === undefined) throw new Error('theme bootstrap script missing')
    runInNewContext(source, { document, matchMedia: globalThis.matchMedia })
    expect(document.documentElement.style.fontSize).toBe('18px')
    expect(document.documentElement.getAttribute('data-dsh-theme')).toBe('celadon')
    expect(document.documentElement.hasAttribute('data-dsh-skin')).toBe(false)
    expect(document.body.style.getPropertyValue('--dsw-alias-bg-base')).toBe('#f3faf7')
    expect(document.body.style.getPropertyValue('--dsw-alias-glass-opacity')).toBe('70%')
  })

  it('embeds 0% glass while the transparent theme is effective, but only with a wallpaper', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const withWallpaper = buildThemeBootPayload({
      ...DEFAULT_THEME_SETTINGS,
      customThemes: [],
      glassOpacity: 70,
      transparentTheme: true,
      wallpaperImage: png,
    })
    expect(withWallpaper.glassOpacity).toBe(0)
    const withoutWallpaper = buildThemeBootPayload({
      ...DEFAULT_THEME_SETTINGS,
      customThemes: [],
      glassOpacity: 70,
      transparentTheme: true,
    })
    expect(withoutWallpaper.glassOpacity).toBe(70)
    // Keep the saved slider in the payload for hosts without acrylic support.
    const withAcrylic = buildThemeBootPayload({
      ...DEFAULT_THEME_SETTINGS,
      customThemes: [],
      glassOpacity: 70,
      transparentTheme: true,
      windowAcrylic: true,
      wallpaperImage: png,
    })
    expect(withAcrylic.glassOpacity).toBe(70)
  })

  it('boots with the standard frosted tint only when window acrylic is supported', () => {
    const payload = buildThemeBootPayload({
      ...DEFAULT_THEME_SETTINGS,
      customThemes: [],
      windowAcrylic: true,
      glassOpacity: 45,
    })
    expect(payload.windowAcrylic).toBe(true)
    const [, body] = bootThemeInjections(payload)
    if (body?.kind !== 'script') throw new Error('theme body bootstrap row is not a script')
    // Without the preload's support mark the request stays inert.
    runInNewContext(body.text, { document, matchMedia: globalThis.matchMedia })
    expect(document.documentElement.hasAttribute('data-dsh-window-material')).toBe(false)
    expect(document.body.style.getPropertyValue('--dsw-alias-glass-opacity')).toBe('45%')
    // A marked window gets the material attribute before the client activates, preserving full 0-100% glassOpacity.
    document.documentElement.setAttribute('data-window-material-supported', '')
    runInNewContext(body.text, { document, matchMedia: globalThis.matchMedia })
    expect(document.documentElement.getAttribute('data-dsh-window-material')).toBe('acrylic')
    expect(document.body.style.getPropertyValue('--dsw-alias-glass-opacity')).toBe('45%')
    expect(document.body.style.getPropertyValue('--dsh-material-solidity')).toBe('45%')
    // Minimal mode suspends the request even on a marked window.
    const minimal = buildThemeBootPayload({
      ...DEFAULT_THEME_SETTINGS,
      customThemes: [],
      windowAcrylic: true,
      minimalMode: true,
    })
    const [, minimalBody] = bootThemeInjections(minimal)
    if (minimalBody?.kind !== 'script') throw new Error('theme body bootstrap row is not a script')
    runInNewContext(minimalBody.text, { document, matchMedia: globalThis.matchMedia })
    expect(document.documentElement.hasAttribute('data-dsh-window-material')).toBe(false)
  })

  it('embeds a transparent rail fill while the sidebar mask is hidden', () => {
    // The flag ships on: the default payload already carries the rewrite.
    const payload = buildThemeBootPayload({ ...DEFAULT_THEME_SETTINGS, customThemes: [] })
    expect(payload.lightTokens['--dsh-sidebar-rail-fill']).toBe('transparent')
    expect(payload.darkTokens['--dsh-sidebar-rail-fill']).toBe('transparent')
    const masked = buildThemeBootPayload({
      ...DEFAULT_THEME_SETTINGS,
      customThemes: [],
      sidebarMaskHidden: false,
    })
    expect(masked.lightTokens['--dsh-sidebar-rail-fill']).toBeUndefined()
  })

  it('keeps gradient pre-plugin tokens free of transparent canvas leaks and honors full 0-100 glassOpacity + boot token handoff', () => {
    const gradientPayload = buildThemeBootPayload({
      ...DEFAULT_THEME_SETTINGS,
      customThemes: [],
      backgroundEffect: 'gradient',
      glassOpacity: 25,
    })
    expect(gradientPayload.lightTokens['--dsw-alias-bg-base']).toBeUndefined()
    expect(gradientPayload.darkTokens['--dsw-alias-bg-base']).toBeUndefined()
    expect(gradientPayload.lightTokens['--dsh-workspace-surface-bg']).toBeUndefined()

    document.documentElement.removeAttribute('data-window-material-supported')
    document.documentElement.setAttribute('data-window-crystal-supported', '')
    try {
      const crystalPayload = buildThemeBootPayload({
        ...DEFAULT_THEME_SETTINGS,
        customThemes: [],
        windowCrystal: true,
        glassOpacity: 25,
      })
      const [, crystalBody] = bootThemeInjections(crystalPayload)
      if (crystalBody?.kind !== 'script') throw new Error('theme body bootstrap row is not a script')
      runInNewContext(crystalBody.text, { document, matchMedia: globalThis.matchMedia })
      expect(document.documentElement.getAttribute('data-dsh-window-material')).toBe('crystal')
      expect(document.documentElement.getAttribute('data-dsh-backdrop')).toBe('crystal')
      expect(document.body.style.getPropertyValue('--dsw-alias-glass-opacity')).toBe('25%')
      expect(document.body.style.getPropertyValue('--dsh-material-solidity')).toBe('25%')
      expect(document.body.dataset.dshBootTokens).toContain('--dsw-alias-glass-opacity')
      expect(document.body.dataset.dshBootTokens).toContain('--dsh-material-solidity')
    } finally {
      document.documentElement.removeAttribute('data-window-crystal-supported')
    }
  })

  it('stamps html[data-dsh-backdrop] before plugin activation across solid, gradient, wallpaper, acrylic, and minimal modes', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const run = (overrides: Partial<typeof DEFAULT_THEME_SETTINGS>) => {
      const payload = buildThemeBootPayload({ ...DEFAULT_THEME_SETTINGS, customThemes: [], ...overrides })
      const [, body] = bootThemeInjections(payload)
      if (body?.kind !== 'script') throw new Error('theme body bootstrap row is not a script')
      runInNewContext(body.text, { document, matchMedia: globalThis.matchMedia })
      return payload
    }

    expect(run({ backgroundEffect: 'none', wallpaperImage: '' }).backdropBase).toBe('solid')
    expect(document.documentElement.getAttribute('data-dsh-backdrop')).toBe('solid')

    expect(run({ backgroundEffect: 'gradient', wallpaperImage: '' }).backdropBase).toBe('gradient')
    expect(document.documentElement.getAttribute('data-dsh-backdrop')).toBe('gradient')

    expect(run({ backgroundEffect: 'gradient', wallpaperImage: png }).backdropBase).toBe('wallpaper')
    expect(document.documentElement.getAttribute('data-dsh-backdrop')).toBe('wallpaper')

    document.documentElement.setAttribute('data-window-material-supported', '')
    run({ windowAcrylic: true, wallpaperImage: '', backgroundEffect: 'gradient' })
    expect(document.documentElement.getAttribute('data-dsh-backdrop')).toBe('acrylic')
    expect(document.documentElement.getAttribute('data-dsh-window-material')).toBe('acrylic')

    run({ windowAcrylic: true, wallpaperImage: png, backgroundEffect: 'gradient' })
    expect(document.documentElement.getAttribute('data-dsh-backdrop')).toBe('acrylic')

    document.documentElement.setAttribute('data-window-transparency-disabled', '')
    run({ windowAcrylic: true, wallpaperImage: png, backgroundEffect: 'gradient' })
    expect(document.documentElement.getAttribute('data-dsh-backdrop')).toBe('wallpaper')
    expect(document.documentElement.hasAttribute('data-dsh-window-material')).toBe(false)
    document.documentElement.removeAttribute('data-window-transparency-disabled')

    run({ windowCrystal: true, windowAcrylic: false, wallpaperImage: png, backgroundEffect: 'gradient' })
    expect(document.documentElement.getAttribute('data-dsh-backdrop')).toBe('crystal')
    expect(document.documentElement.getAttribute('data-dsh-window-material')).toBe('crystal')

    run({ activeLightThemeId: 'codex', activeDarkThemeId: 'codex', windowAcrylic: true, windowCrystal: true })
    expect(document.documentElement.hasAttribute('data-dsh-window-material')).toBe(false)
    expect(document.body.style.getPropertyValue('--dsw-alias-glass-opacity')).toBe('100%')

    expect(run({ minimalMode: true, windowAcrylic: true, windowCrystal: true, wallpaperImage: png, backgroundEffect: 'gradient' }).backdropBase).toBe('solid')
    expect(document.documentElement.getAttribute('data-dsh-backdrop')).toBe('solid')
  })
})
