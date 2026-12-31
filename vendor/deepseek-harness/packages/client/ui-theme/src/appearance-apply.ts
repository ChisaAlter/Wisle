/** Document extras the presenter does not own: root font-size and family stacks. */

import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_INTERFACE_FONT_SIZE,
} from './theme-family.ts'
import {
  TRANSPARENT_ATTR, WINDOW_MATERIAL_ATTR, applyWallpaperLayer, disposeWallpaperLayer, isWallpaperDataUrl,
} from './wallpaper.ts'
import { applyCursorFxLayer, disposeCursorFxLayer } from './cursor-fx.ts'
import { applyEclipseFxState, disposeEclipseFxLayer } from './eclipse-fx.ts'
import { resetThemeTransition } from './theme-transition.ts'
import { BACKDROP_ATTR, resolveBackdropMode, type BackdropMode, type BackdropModeInput } from './boot-theme.ts'
import { windowCrystalSupported, windowMaterialSupported, windowTransparencyDisabled, type BackgroundEffect } from './theme-settings.ts'

export { BACKDROP_ATTR, resolveBackdropMode, type BackdropMode, type BackdropModeInput }

const DEFAULT_SANS_STACK = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Helvetica, Arial, sans-serif"
const DEFAULT_CODE_STACK = "'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas, 'Liberation Mono', Menlo, Courier, 'PingFang SC', 'Microsoft YaHei'"

/** Root attribute gating the button hover sheen in `metallic-paint.css`. */
export const METALLIC_PAINT_ATTR = 'data-dsh-metallic-paint'

/**
 * Quote a user-entered family name when it is not a bare CSS ident.
 * @param name - one family token.
 * @returns a safe CSS family token.
 */
export function quoteFontFamilyName(name: string): string {
  const bare = name.trim()
  if (bare.length === 0) return ''
  if (/^(['"]).*\1$/.test(bare)) return bare
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(bare)) return bare
  return `"${bare.replaceAll('"', '')}"`
}

/**
 * Turn a user font preference into a CSS font-family list, or null when empty.
 * @param input - one name or a comma-separated list.
 * @returns a CSS list, or null.
 */
export function cssFontFamilies(input: string): string | null {
  const families = input.split(',').map(quoteFontFamilyName).filter(name => name.length > 0)
  return families.length > 0 ? families.join(', ') : null
}

/**
 * Prepend a custom family list to the product default stack.
 * @param custom - user preference.
 * @param defaultStack - sheet default.
 * @returns the resolved stack.
 */
export function appearanceFontStack(custom: string, defaultStack: string): string {
  const families = cssFontFamilies(custom)
  return families === null ? defaultStack : `${families}, ${defaultStack}`
}

/** Font and size extras applied on the document root. */
export interface AppearanceDocumentExtras {
  /** Suspend decorative layers; saved values remain unchanged. */
  minimalMode?: boolean
  /** Interface font preference. */
  fontFamilySans: string
  /** Monospace font preference. */
  fontFamilyCode: string
  /** Root font size in px. */
  fontSizeInterface: number
  /** Code font size in px (published as a custom property). */
  fontSizeCode: number
  /** Composer font preference. */
  fontFamilyComposer?: string
  /** Terminal font preference. */
  fontFamilyTerminal?: string
  /** Wallpaper data URL; empty clears the layer. */
  wallpaperImage?: string
  /** Frosted-glass blur percent. */
  wallpaperBlur?: number
  /** Pixelation percent. */
  wallpaperPixelate?: number
  /** Ambient backdrop effect; paints only while no wallpaper is set. */
  backgroundEffect?: BackgroundEffect
  /** Ambient backdrop color overrides (theme tokens paint empty slots). */
  backgroundEffectColors?: readonly string[]
  /** Ambient backdrop speed percent. */
  backgroundEffectSpeed?: number
  /** Ambient backdrop bloom count. */
  backgroundEffectCount?: number
  /** Bloom shape variant the gradient paints. */
  backgroundEffectVariant?: string
  /** Resolved color scheme of the active theme snapshot (eliminates DOM-sync lag on theme/change). */
  colorScheme?: 'light' | 'dark'
  /** Active presentation skin of the theme snapshot (eliminates DOM-sync lag on theme/change). */
  skin?: string
  /** Active theme's `--dsw-specific-gradient-*` tokens (eliminates DOM-sync lag on theme/change). */
  themeGradientTokens?: Readonly<Record<string, string>>
  /** Pointer decoration layer switch (指针特效). */
  cursorEffectEnabled?: boolean
  /** Pointer decoration: `trail` or `splash`. */
  cursorEffect?: string
  /** Pointer palette overrides; empty follows the theme accent. */
  cursorEffectColors?: readonly string[]
  /** Pointer decoration speed percent. */
  cursorEffectSpeed?: number
  /** Pointer decoration size percent. */
  cursorEffectSize?: number
  /** Transparent theme flag; effective only while a wallpaper is live. */
  transparentTheme?: boolean
  /**
   * Window acrylic flag (亚克力毛玻璃). Effective only while the shell reported
   * acrylic support; while effective the wallpaper and gradient layers stay
   * stored but stop painting so they cannot cover the native blur, and the
   * transparent theme pauses with the wallpaper it needs.
   */
  windowAcrylic?: boolean
  /**
   * Window crystal flag (水晶直透). Full-window clear desktop transparency on
   * Win10/Win11 without requiring Win11 acrylic support; outranks acrylic,
   * wallpaper, and ambient gradient while active.
   */
  windowCrystal?: boolean
  /** Button hover sheen switch (按钮悬停光泽); absent means off. */
  metallicPaintEnabled?: boolean
}

/**
 * Sync window focus/visibility state onto `documentElement` so non-menu backdrop
 * blur layers degrade smoothly when unfocused/hidden and release GPU idle load.
 */
export const WINDOW_BLURRED_ATTR = 'data-dshd-window-blurred'

let unbindWindowBlurState: (() => void) | null = null

function syncWindowBlurAttr(): void {
  if (typeof document === 'undefined') return
  const hidden = document.visibilityState === 'hidden'
  const unfocused = typeof document.hasFocus === 'function' && !document.hasFocus()
  document.documentElement.toggleAttribute(WINDOW_BLURRED_ATTR, hidden || unfocused)
}

function bindWindowBlurObserver(): void {
  syncWindowBlurAttr()
  if (unbindWindowBlurState !== null || typeof window === 'undefined' || typeof document === 'undefined') return
  const onFocus = (): void => { syncWindowBlurAttr() }
  const onBlur = (): void => { document.documentElement.setAttribute(WINDOW_BLURRED_ATTR, '') }
  const onVisibility = (): void => { syncWindowBlurAttr() }
  window.addEventListener('focus', onFocus)
  window.addEventListener('blur', onBlur)
  document.addEventListener('visibilitychange', onVisibility)
  unbindWindowBlurState = () => {
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('visibilitychange', onVisibility)
    unbindWindowBlurState = null
  }
}

/**
 * Write typography extras onto `documentElement`. Safe in non-browser tests.
 * @param extras - current appearance extras.
 */
export function applyAppearanceDocumentExtras(extras: AppearanceDocumentExtras): void {
  if (typeof document === 'undefined') return
  bindWindowBlurObserver()
  const root = document.documentElement
  const minimal = extras.minimalMode === true
  if (root.hasAttribute('data-dsh-minimal') !== minimal) {
    root.toggleAttribute('data-dsh-minimal', minimal)
    document.dispatchEvent(new Event('dsh:render-mode'))
  }
  root.style.fontSize = `${extras.fontSizeInterface || DEFAULT_INTERFACE_FONT_SIZE}px`
  const sans = appearanceFontStack(extras.fontFamilySans, DEFAULT_SANS_STACK)
  const code = appearanceFontStack(extras.fontFamilyCode, DEFAULT_CODE_STACK)
  root.style.setProperty('--dsw-font-family', sans)
  root.style.setProperty('--ds-font-family-code', code)
  root.style.setProperty('--dsw-font-size-code', `${extras.fontSizeCode || DEFAULT_CODE_FONT_SIZE}px`)
  root.style.setProperty(
    '--dsw-font-family-composer',
    appearanceFontStack(extras.fontFamilyComposer ?? '', sans),
  )
  root.style.setProperty(
    '--dsw-font-family-terminal',
    appearanceFontStack(extras.fontFamilyTerminal ?? '', code),
  )
  // Native window materials (crystal > acrylic) outrank painted backdrops:
  // crystal works on Win10/Win11 when supported;
  // acrylic requires windowMaterialSupported(). While either is effective,
  // wallpaper and gradient stay stored but stop painting.
  const crystal = !minimal && extras.windowCrystal === true && windowCrystalSupported()
  const acrylic = !minimal && !crystal && extras.windowAcrylic === true && windowMaterialSupported() && !windowTransparencyDisabled()
  if (crystal) root.setAttribute(WINDOW_MATERIAL_ATTR, 'crystal')
  else if (acrylic) root.setAttribute(WINDOW_MATERIAL_ATTR, 'acrylic')
  else root.removeAttribute(WINDOW_MATERIAL_ATTR)
  const nativeMaterial = crystal || acrylic
  const wallpaperImage = minimal || nativeMaterial ? '' : extras.wallpaperImage ?? ''
  const backgroundEffect: BackgroundEffect = minimal || nativeMaterial ? 'none' : extras.backgroundEffect ?? 'none'
  const backdrop = resolveBackdropMode({
    minimalMode: minimal,
    crystal,
    acrylic,
    wallpaperImage,
    backgroundEffect,
  })
  root.setAttribute(BACKDROP_ATTR, backdrop)
  applyWallpaperLayer({
    wallpaperImage,
    wallpaperBlur: extras.wallpaperBlur ?? 0,
    wallpaperPixelate: extras.wallpaperPixelate ?? 0,
    backgroundEffect,
    backgroundEffectColors: extras.backgroundEffectColors ?? [],
    backgroundEffectSpeed: extras.backgroundEffectSpeed,
    backgroundEffectCount: extras.backgroundEffectCount,
    backgroundEffectVariant: extras.backgroundEffectVariant,
    colorScheme: extras.colorScheme,
    skin: extras.skin,
    themeGradientTokens: extras.themeGradientTokens,
  })
  applyCursorFxLayer({
    cursorEffectEnabled: !minimal && extras.cursorEffectEnabled === true,
    cursorEffect: extras.cursorEffect,
    cursorEffectColors: extras.cursorEffectColors ?? [],
    cursorEffectSpeed: extras.cursorEffectSpeed,
    cursorEffectSize: extras.cursorEffectSize,
  })
  applyEclipseFxState({
    colorScheme: extras.colorScheme ?? 'light',
    minimalMode: minimal,
  })
  // The transparent theme needs the painted wallpaper: while native window
  // material (or Minimal mode) suppresses the layer it pauses too.
  root.toggleAttribute(
    TRANSPARENT_ATTR,
    !minimal && !nativeMaterial && extras.transparentTheme === true && isWallpaperDataUrl(wallpaperImage),
  )
  root.toggleAttribute(METALLIC_PAINT_ATTR, !minimal && extras.metallicPaintEnabled === true)
}

/**
 * Tear down DOM-mounted backdrop and pointer-effect layers when `ui-theme`
 * unmounts or hot-replaces, preventing orphaned unstyled canvases and active
 * animation loops from surviving plugin disposal.
 */
export function disposeAppearanceDocumentExtras(): void {
  unbindWindowBlurState?.()
  disposeWallpaperLayer()
  disposeCursorFxLayer()
  disposeEclipseFxLayer()
  resetThemeTransition()
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.removeAttribute(WINDOW_BLURRED_ATTR)
  root.removeAttribute(TRANSPARENT_ATTR)
  root.removeAttribute(METALLIC_PAINT_ATTR)
}
