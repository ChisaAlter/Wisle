// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as settingsApply, inject as settingsInject } from '@deepseek-ai/dsh-client-ui-settings/client'
import { apply as themeApply, inject as themeInject } from '@deepseek-ai/dsh-client-ui-theme/client'
import {
  appearanceFontStack, applyAppearanceDocumentExtras, BACKDROP_ATTR, cssFontFamilies,
  disposeAppearanceDocumentExtras, METALLIC_PAINT_ATTR, quoteFontFamilyName, resolveBackdropMode,
  WINDOW_BLURRED_ATTR,
} from '../src/appearance-apply.ts'
import {
  GRADIENT_ATTR, GRADIENT_CANVAS_ID, GRADIENT_LAYER_ID, TRANSPARENT_ATTR, WALLPAPER_ATTR, WALLPAPER_LAYER_ID,
  WINDOW_MATERIAL_ATTR,
} from '../src/wallpaper.ts'
import {
  DEFAULT_THEME_SETTINGS, THEME_SETTINGS_NAMESPACE, ThemeSettingsSchema, WINDOW_MATERIAL_SUPPORTED_ATTR,
} from '../src/theme-settings.ts'
import { CURSOR_FX_LAYER_ID } from '../src/cursor-fx.ts'

afterEach(() => {
  document.documentElement.style.fontSize = ''
  document.documentElement.removeAttribute(BACKDROP_ATTR)
  document.documentElement.removeAttribute(METALLIC_PAINT_ATTR)
  document.documentElement.removeAttribute(WINDOW_MATERIAL_ATTR)
  document.documentElement.removeAttribute(WINDOW_MATERIAL_SUPPORTED_ATTR)
  document.documentElement.style.removeProperty('--dsw-font-family')
  document.documentElement.style.removeProperty('--ds-font-family-code')
  document.documentElement.style.removeProperty('--dsw-font-size-code')
  document.documentElement.style.removeProperty('--dsw-font-family-composer')
  document.documentElement.style.removeProperty('--dsw-font-family-terminal')
})

describe('font stack helpers', () => {
  it('quotes family names that are not CSS idents', () => {
    expect(quoteFontFamilyName('Inter')).toBe('Inter')
    expect(quoteFontFamilyName('Source Han Sans')).toBe('"Source Han Sans"')
    expect(quoteFontFamilyName('"Already"')).toBe('"Already"')
    expect(quoteFontFamilyName('  ')).toBe('')
  })

  it('turns a comma list into a CSS family list or null', () => {
    expect(cssFontFamilies('')).toBeNull()
    expect(cssFontFamilies('Inter, Source Han Sans')).toBe('Inter, "Source Han Sans"')
  })

  it('prepends a custom list to the product default stack', () => {
    expect(appearanceFontStack('', 'Arial')).toBe('Arial')
    expect(appearanceFontStack('Inter', 'Arial')).toBe('Inter, Arial')
  })
})

describe('applyAppearanceDocumentExtras', () => {
  it('writes size and family extras onto the document root', () => {
    applyAppearanceDocumentExtras({
      fontFamilySans: 'Inter',
      fontFamilyCode: 'JetBrains Mono',
      fontSizeInterface: 18,
      fontSizeCode: 14,
      fontFamilyComposer: 'Georgia',
      fontFamilyTerminal: 'IBM Plex Mono',
    })
    expect(document.documentElement.style.fontSize).toBe('18px')
    expect(document.documentElement.style.getPropertyValue('--dsw-font-family')).toContain('Inter')
    expect(document.documentElement.style.getPropertyValue('--ds-font-family-code')).toContain('JetBrains Mono')
    expect(document.documentElement.style.getPropertyValue('--dsw-font-size-code')).toBe('14px')
    expect(document.documentElement.style.getPropertyValue('--dsw-font-family-composer')).toContain('Georgia')
    expect(document.documentElement.style.getPropertyValue('--dsw-font-family-terminal')).toContain('IBM Plex Mono')
  })

  it('falls back to product defaults when sizes are zero', () => {
    applyAppearanceDocumentExtras({
      fontFamilySans: '',
      fontFamilyCode: '',
      fontSizeInterface: 0,
      fontSizeCode: 0,
    })
    expect(document.documentElement.style.fontSize).toBe('16px')
    expect(document.documentElement.style.getPropertyValue('--dsw-font-size-code')).toBe('13px')
  })

  it('paints and clears the wallpaper layer from appearance extras', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    applyAppearanceDocumentExtras({
      fontFamilySans: '',
      fontFamilyCode: '',
      fontSizeInterface: 16,
      fontSizeCode: 13,
      wallpaperImage: png,
      wallpaperBlur: 50,
      wallpaperPixelate: 25,
    })
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(true)
    expect(document.getElementById(WALLPAPER_LAYER_ID)).not.toBeNull()
    expect(document.documentElement.style.getPropertyValue('--dsh-wallpaper-blur')).toBe('20px')
    applyAppearanceDocumentExtras({
      fontFamilySans: '',
      fontFamilyCode: '',
      fontSizeInterface: 16,
      fontSizeCode: 13,
    })
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(false)
    expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
  })

  it('paints the ambient gradient only while no wallpaper is set', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    applyAppearanceDocumentExtras({ ...base, backgroundEffect: 'gradient' })
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(true)
    expect(document.getElementById(GRADIENT_LAYER_ID)).not.toBeNull()
    applyAppearanceDocumentExtras({ ...base, backgroundEffect: 'gradient', wallpaperImage: png })
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(true)
    applyAppearanceDocumentExtras(base)
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(false)
    expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
  })

  it('accepts pointer-effect extras and fails closed without canvas support', () => {
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    applyAppearanceDocumentExtras({
      ...base,
      cursorEffectEnabled: true,
      cursorEffect: 'trail',
      cursorEffectColors: ['#112233'],
      cursorEffectSpeed: 100,
      cursorEffectSize: 100,
    })
    // jsdom has no canvas 2D: the engine fails closed and leaves no residue.
    expect(document.getElementById(CURSOR_FX_LAYER_ID)).toBeNull()
  })

  it('flips the transparent-theme attribute only while a wallpaper is live', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    // Flag on without a wallpaper: the attribute stays off.
    applyAppearanceDocumentExtras({ ...base, transparentTheme: true })
    expect(document.documentElement.hasAttribute(TRANSPARENT_ATTR)).toBe(false)
    // Flag plus wallpaper: the attribute lands.
    applyAppearanceDocumentExtras({ ...base, transparentTheme: true, wallpaperImage: png })
    expect(document.documentElement.hasAttribute(TRANSPARENT_ATTR)).toBe(true)
    // Flag off clears it again.
    applyAppearanceDocumentExtras({ ...base, transparentTheme: false, wallpaperImage: png })
    expect(document.documentElement.hasAttribute(TRANSPARENT_ATTR)).toBe(false)
    applyAppearanceDocumentExtras(base)
  })

  it('marks the window material and suppresses painted backdrops while acrylic is effective', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    document.documentElement.setAttribute(WINDOW_MATERIAL_SUPPORTED_ATTR, '')
    // Flag on with support: the material attribute lands and a stored
    // wallpaper stops painting so it cannot cover the native blur.
    applyAppearanceDocumentExtras({ ...base, windowAcrylic: true, wallpaperImage: png })
    expect(document.documentElement.getAttribute(WINDOW_MATERIAL_ATTR)).toBe('acrylic')
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(false)
    expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
    // Flag off: the stored wallpaper paints again.
    applyAppearanceDocumentExtras({ ...base, windowAcrylic: false, wallpaperImage: png })
    expect(document.documentElement.hasAttribute(WINDOW_MATERIAL_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(true)
    expect(document.getElementById(WALLPAPER_LAYER_ID)).not.toBeNull()
    applyAppearanceDocumentExtras(base)
    expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
  })

  it('keeps the material attribute inert without shell support or under minimal mode', () => {
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    // No support mark: the flag stays inert and the gradient still paints.
    applyAppearanceDocumentExtras({ ...base, windowAcrylic: true, backgroundEffect: 'gradient' })
    expect(document.documentElement.hasAttribute(WINDOW_MATERIAL_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(true)
    // Supported but minimal mode: the material attribute stays off.
    document.documentElement.setAttribute(WINDOW_MATERIAL_SUPPORTED_ATTR, '')
    applyAppearanceDocumentExtras({ ...base, windowAcrylic: true, minimalMode: true })
    expect(document.documentElement.hasAttribute(WINDOW_MATERIAL_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(false)
    applyAppearanceDocumentExtras(base)
  })

  it('pauses the transparent theme while acrylic suppresses its wallpaper', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    document.documentElement.setAttribute(WINDOW_MATERIAL_SUPPORTED_ATTR, '')
    // Acrylic suppresses the painted wallpaper, so the transparent theme
    // that needs it pauses too.
    applyAppearanceDocumentExtras({ ...base, windowAcrylic: true, transparentTheme: true, wallpaperImage: png })
    expect(document.documentElement.getAttribute(WINDOW_MATERIAL_ATTR)).toBe('acrylic')
    expect(document.documentElement.hasAttribute(TRANSPARENT_ATTR)).toBe(false)
    expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
    // Flag off: the stored wallpaper returns and the transparent theme resumes.
    applyAppearanceDocumentExtras({ ...base, windowAcrylic: false, transparentTheme: true, wallpaperImage: png })
    expect(document.documentElement.hasAttribute(WINDOW_MATERIAL_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute(TRANSPARENT_ATTR)).toBe(true)
    applyAppearanceDocumentExtras(base)
  })

  it('flips the metallic-paint attribute from the button-sheen flag', () => {
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    // Absent flag matches the shipped default: the sheen stays off.
    applyAppearanceDocumentExtras(base)
    expect(document.documentElement.hasAttribute(METALLIC_PAINT_ATTR)).toBe(false)
    applyAppearanceDocumentExtras({ ...base, metallicPaintEnabled: false })
    expect(document.documentElement.hasAttribute(METALLIC_PAINT_ATTR)).toBe(false)
    // On sets the attribute the CSS rule keys on.
    applyAppearanceDocumentExtras({ ...base, metallicPaintEnabled: true })
    expect(document.documentElement.hasAttribute(METALLIC_PAINT_ATTR)).toBe(true)
    applyAppearanceDocumentExtras({ ...base, metallicPaintEnabled: false })
    expect(document.documentElement.hasAttribute(METALLIC_PAINT_ATTR)).toBe(false)
  })

  it('derives the single canonical data-dsh-backdrop attribute across all four modes and minimal fallback', () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }

    expect(resolveBackdropMode({})).toBe('solid')
    expect(resolveBackdropMode({ backgroundEffect: 'gradient' })).toBe('gradient')
    expect(resolveBackdropMode({ backgroundEffect: 'gradient', wallpaperImage: png })).toBe('wallpaper')
    expect(resolveBackdropMode({ acrylic: true, wallpaperImage: png, backgroundEffect: 'gradient' })).toBe('acrylic')
    expect(resolveBackdropMode({ minimalMode: true, acrylic: true, wallpaperImage: png, backgroundEffect: 'gradient' })).toBe('solid')

    applyAppearanceDocumentExtras(base)
    expect(document.documentElement.getAttribute(BACKDROP_ATTR)).toBe('solid')

    applyAppearanceDocumentExtras({ ...base, backgroundEffect: 'gradient' })
    expect(document.documentElement.getAttribute(BACKDROP_ATTR)).toBe('gradient')

    applyAppearanceDocumentExtras({ ...base, backgroundEffect: 'gradient', wallpaperImage: png })
    expect(document.documentElement.getAttribute(BACKDROP_ATTR)).toBe('wallpaper')

    document.documentElement.setAttribute(WINDOW_MATERIAL_SUPPORTED_ATTR, '')
    applyAppearanceDocumentExtras({ ...base, windowAcrylic: true, wallpaperImage: png, backgroundEffect: 'gradient' })
    expect(document.documentElement.getAttribute(BACKDROP_ATTR)).toBe('acrylic')

    applyAppearanceDocumentExtras({ ...base, minimalMode: true, windowAcrylic: true, wallpaperImage: png, backgroundEffect: 'gradient' })
    expect(document.documentElement.getAttribute(BACKDROP_ATTR)).toBe('solid')
    expect(document.documentElement.hasAttribute('data-dsh-surface-mode')).toBe(false)
    applyAppearanceDocumentExtras(base)
  })

  it('switches cleanly from gradient to acrylic and back when windowAcrylic toggles with material support', () => {
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    document.documentElement.setAttribute(WINDOW_MATERIAL_SUPPORTED_ATTR, '')

    // Start in ambient gradient mode (no wallpaper).
    applyAppearanceDocumentExtras({ ...base, backgroundEffect: 'gradient', windowAcrylic: false })
    expect(document.documentElement.getAttribute(BACKDROP_ATTR)).toBe('gradient')
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(true)
    expect(document.getElementById(GRADIENT_LAYER_ID)).not.toBeNull()
    expect(document.documentElement.hasAttribute(WINDOW_MATERIAL_ATTR)).toBe(false)

    // Turning on windowAcrylic outranks gradient immediately and tears down #dsh-gradient.
    applyAppearanceDocumentExtras({ ...base, backgroundEffect: 'gradient', windowAcrylic: true })
    expect(document.documentElement.getAttribute(BACKDROP_ATTR)).toBe('acrylic')
    expect(document.documentElement.getAttribute(WINDOW_MATERIAL_ATTR)).toBe('acrylic')
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(false)
    expect(document.getElementById(GRADIENT_LAYER_ID)).toBeNull()

    // Turning off windowAcrylic cleanly restores gradient.
    applyAppearanceDocumentExtras({ ...base, backgroundEffect: 'gradient', windowAcrylic: false })
    expect(document.documentElement.getAttribute(BACKDROP_ATTR)).toBe('gradient')
    expect(document.documentElement.hasAttribute(WINDOW_MATERIAL_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(true)

    applyAppearanceDocumentExtras(base)
  })

  it('disposes the backdrop layer, gradient canvas, and attributes on teardown and remounts cleanly', () => {
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    applyAppearanceDocumentExtras({
      ...base,
      backgroundEffect: 'gradient',
      metallicPaintEnabled: true,
    })
    const initialCanvas = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement | null
    expect(document.getElementById(WALLPAPER_LAYER_ID)).not.toBeNull()
    expect(document.getElementById(GRADIENT_LAYER_ID)).not.toBeNull()
    expect(initialCanvas).not.toBeNull()
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(true)
    expect(document.documentElement.hasAttribute(METALLIC_PAINT_ATTR)).toBe(true)

    disposeAppearanceDocumentExtras()

    expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
    expect(document.getElementById(GRADIENT_LAYER_ID)).toBeNull()
    expect(document.getElementById(GRADIENT_CANVAS_ID)).toBeNull()
    expect(initialCanvas?.width).toBe(0)
    expect(initialCanvas?.height).toBe(0)
    expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute(WALLPAPER_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute(TRANSPARENT_ATTR)).toBe(false)
    expect(document.documentElement.hasAttribute(METALLIC_PAINT_ATTR)).toBe(false)

    // Re-applying after teardown recreates a fresh wallpaper/gradient DOM tree.
    applyAppearanceDocumentExtras({ ...base, backgroundEffect: 'gradient' })
    expect(document.getElementById(WALLPAPER_LAYER_ID)).not.toBeNull()
    expect(document.getElementById(GRADIENT_CANVAS_ID)).not.toBeNull()
    expect(document.getElementById(GRADIENT_CANVAS_ID)).not.toBe(initialCanvas)
    disposeAppearanceDocumentExtras()
  })

  it('tears down #dsh-wallpaper and stops the ambient fluid rAF loop when ui-theme plugin disposes, then remounts cleanly', async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
      rafCallbacks.delete(id)
    })
    const ctx = new Context()
    try {
      await ctx.plugin(SlotRegistry).await()
      const locale = new LocaleRuntime(ctx)
      ctx.provide('locale', locale)
      const namespace = {
        ns: THEME_SETTINGS_NAMESPACE,
        schema: ThemeSettingsSchema.toJSON(),
        value: { ...DEFAULT_THEME_SETTINGS, backgroundEffect: 'gradient' },
        autoGenerate: true,
        applies: 'live' as const,
        secrets: [],
        revision: 0,
      }
      ctx.provide('connection', {
        api: {
          settings: {
            describe: () => Promise.resolve({
              rpcId: 'theme-teardown-test' as never,
              result: { ok: true, value: { writable: true, hasDocument: true, namespaces: [namespace] } },
            }),
          },
        },
        isLoopback: true,
      } as never)
      const remote = new TestRemote(ctx, {
        settings: {
          describe: () => Promise.resolve({
            ok: true as const,
            value: { writable: true, hasDocument: true, namespaces: [namespace] },
          }),
          mutate: () => Promise.resolve({ ok: true as const, value: namespace }),
        },
      })
      remote.$host = { home: undefined, isLoopback: true }
      await ctx.plugin({ inject: [...settingsInject], apply: settingsApply }).await()

      const firstFiber = ctx.plugin({ inject: [...themeInject], apply: themeApply })
      await firstFiber.await()

      const firstLayer = document.getElementById(WALLPAPER_LAYER_ID)
      const firstCanvas = document.getElementById(GRADIENT_CANVAS_ID) as HTMLCanvasElement | null
      expect(firstLayer).not.toBeNull()
      expect(firstCanvas).not.toBeNull()
      expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(true)

      await firstFiber.dispose()

      expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
      expect(document.getElementById(GRADIENT_LAYER_ID)).toBeNull()
      expect(document.getElementById(GRADIENT_CANVAS_ID)).toBeNull()
      expect(firstCanvas?.width).toBe(0)
      expect(firstCanvas?.height).toBe(0)
      expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(false)
      expect(rafCallbacks.size).toBe(0)

      // Remounting ui-theme (simulating HMR replacement) cleanly restores the backdrop layer.
      const secondFiber = ctx.plugin({ inject: [...themeInject], apply: themeApply })
      await secondFiber.await()
      const secondCanvas = document.getElementById(GRADIENT_CANVAS_ID)
      expect(document.getElementById(WALLPAPER_LAYER_ID)).not.toBeNull()
      expect(secondCanvas).not.toBeNull()
      expect(secondCanvas).not.toBe(firstCanvas)
      expect(document.documentElement.hasAttribute(GRADIENT_ATTR)).toBe(true)

      await secondFiber.dispose()
      expect(document.getElementById(WALLPAPER_LAYER_ID)).toBeNull()
      expect(rafCallbacks.size).toBe(0)
    } finally {
      await ctx.fiber.dispose()
      disposeAppearanceDocumentExtras()
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it('tracks window focus/blur onto data-dshd-window-blurred and cleans up on dispose', () => {
    const base = { fontFamilySans: '', fontFamilyCode: '', fontSizeInterface: 16, fontSizeCode: 13 }
    let focused = true
    const focusSpy = vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
    try {
      applyAppearanceDocumentExtras(base)
      expect(document.documentElement.hasAttribute(WINDOW_BLURRED_ATTR)).toBe(false)

      focused = false
      window.dispatchEvent(new Event('blur'))
      expect(document.documentElement.hasAttribute(WINDOW_BLURRED_ATTR)).toBe(true)

      focused = true
      window.dispatchEvent(new Event('focus'))
      expect(document.documentElement.hasAttribute(WINDOW_BLURRED_ATTR)).toBe(false)

      disposeAppearanceDocumentExtras()
      expect(document.documentElement.hasAttribute(WINDOW_BLURRED_ATTR)).toBe(false)
    } finally {
      focusSpy.mockRestore()
    }
  })
})
