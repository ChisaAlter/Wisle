/**
 * Theme bootstrap row for the browser's pre-plugin interval. Each index
 * render embeds the current durable built-in preference, content font size,
 * derived alias tokens, and glass solidity. Head CSS colors the document
 * canvas before script execution; the body script resolves only `system`, then
 * writes the same DOM fields ui-layout's ThemePresenter owns after the client
 * plugin tree activates.
 */

import type { IndexInjection } from '@deepseek-ai/dsh-host-webserver'
import { deriveThemeTokens } from './derive.ts'
import {
  DEFAULT_FAMILY_ID, DEFAULT_THEME_SKIN, SIDEBAR_RAIL_FILL_TOKEN, SIDEBAR_UNMASKED_FILL,
  type ThemeSkinId, type ThemeTokens,
} from './theme-family.ts'
import { DEEPSEEK_FAMILY, resolveThemeFamily } from './builtin-families.ts'
import type { OpticalBackdropMode } from './optical-material.ts'
import {
  FONT_ROLES, FONT_SIZE_SPECS, fontFamilyVariable, normalizeFontFamily, sectionFontSizes,
  type FontFamilies, type FontSizes,
  DEFAULT_FONT_SIZE, DEFAULT_PREFERENCE, DEFAULT_THEME_SETTINGS, resolveThemeSettings,
  type BackgroundEffect, type ThemePreference, type ThemeSettings,
} from './theme-settings.ts'
import { TRANSPARENT_GLASS_SOLIDITY, isWallpaperDataUrl } from './wallpaper.ts'

/**
 * Single root attribute advertising the effective document backdrop material
 * for CSS routing (`material.css`, `design-platform.css`, `gradient-shadow-text.css`).
 * Values are strictly `solid | gradient | wallpaper | acrylic | crystal`.
 */
export const BACKDROP_ATTR = 'data-dsh-backdrop'

/** Root attribute naming the active theme family id (`deepseek`, `amber`, `celadon`, …). */
export const THEME_FAMILY_ATTR = 'data-dsh-theme'

/** Effective backdrop material mode projected onto `html[data-dsh-backdrop]`. */
export type BackdropMode = OpticalBackdropMode

/** Inputs that determine the effective backdrop material mode. */
export interface BackdropModeInput {
  readonly minimalMode?: boolean | undefined
  readonly crystal?: boolean | undefined
  readonly acrylic?: boolean | undefined
  readonly wallpaperImage?: string | undefined
  readonly backgroundEffect?: BackgroundEffect | undefined
}

/**
 * Derive the single canonical backdrop mode for `html[data-dsh-backdrop]`.
 * Priority: minimalMode -> solid; crystal -> crystal; acrylic -> acrylic;
 * valid wallpaper -> wallpaper; gradient effect -> gradient; otherwise -> solid.
 * @param input - active rendering mode, material, wallpaper, and gradient state.
 * @returns canonical backdrop mode token.
 */
export function resolveBackdropMode(input: BackdropModeInput): BackdropMode {
  if (input.minimalMode === true) return 'solid'
  if (input.crystal === true) return 'crystal'
  if (input.acrylic === true) return 'acrylic'
  if (isWallpaperDataUrl(input.wallpaperImage ?? '')) return 'wallpaper'
  if (input.backgroundEffect === 'gradient') return 'gradient'
  return 'solid'
}

/** Payload embedded in the pre-plugin bootstrap script. */
export interface ThemeBootPayload {
  /** Rendering mode applied before plugin activation. */
  minimalMode?: boolean
  /** Durable color-scheme preference. */
  preference: ThemePreference
  /** Conversation content font size in px. */
  fontSize: number
  /** Role-specific sizes and normalized family lists. */
  fontSizes: FontSizes
  fontFamilies: FontFamilies
  /** Derived tokens for the light half (empty for the DeepSeek family). */
  lightTokens: ThemeTokens
  /** Derived tokens for the dark half (empty for the DeepSeek family). */
  darkTokens: ThemeTokens
  /** Presentation skin for the light half. */
  lightSkin?: ThemeSkinId
  /** Presentation skin for the dark half. */
  darkSkin?: ThemeSkinId
  /** Resolved theme family id for the light half. */
  lightThemeId?: string
  /** Resolved theme family id for the dark half. */
  darkThemeId?: string
  /** Canvas color for the light half before the token sheet paints. */
  lightBackground?: string
  /** Canvas color for the dark half before the token sheet paints. */
  darkBackground?: string
  /** Interface font size in px. */
  fontSizeInterface: number
  /** Overlay solidity percent (0–100). */
  glassOpacity: number
  /**
   * Window acrylic flag. The body script only honors it when the desktop
   * preload already marked material support, so unsupported hosts never boot
   * transparent.
   */
  windowAcrylic?: boolean
  /**
   * Window crystal material flag (full-window optical glass). Only honored when
   * the desktop preload marked material support.
   */
  windowCrystal?: boolean
  /**
   * Non-native backdrop baseline resolved from durable settings before plugin
   * activation (`solid | gradient | wallpaper`). Combined with host material
   * support in the inline boot script to stamp `html[data-dsh-backdrop]`.
   */
  backdropBase?: Exclude<BackdropMode, 'acrylic' | 'crystal'>
}

function familyFor(settings: ThemeSettings, mode: 'light' | 'dark') {
  const familyId = mode === 'dark' ? settings.activeDarkThemeId : settings.activeLightThemeId
  return resolveThemeFamily(familyId, settings.customThemes)
}

function tokensFor(settings: ThemeSettings, mode: 'light' | 'dark'): ThemeTokens {
  const family = familyFor(settings, mode)
  const baseTokens: ThemeTokens = family.id === DEFAULT_FAMILY_ID ? {} : deriveThemeTokens(family[mode], mode)
  const tokens: ThemeTokens = { ...baseTokens }
  // Pre-plugin boot intentionally keeps solid surface fills until ThemeRuntime
  // mounts #dsh-wallpaper / #dsh-gradient, preventing boot translucency leaks
  // on lowPowerGpu/solid targets. Same sidebarMaskHidden rewrite keeps the rail
  // uniform from first paint.
  if (settings.sidebarMaskHidden) tokens[SIDEBAR_RAIL_FILL_TOKEN] = SIDEBAR_UNMASKED_FILL
  if (settings.minimalMode) tokens['--dsw-alias-glass-opacity'] = '100%'
  return tokens
}

function skinFor(settings: ThemeSettings, mode: 'light' | 'dark'): ThemeSkinId {
  return familyFor(settings, mode).skin ?? DEFAULT_THEME_SKIN
}

function backgroundFor(settings: ThemeSettings, mode: 'light' | 'dark'): string {
  return familyFor(settings, mode)[mode].background
}

/**
 * Build the Host bootstrap payload from a durable section.
 * @param section - accepted Host theme section, or undefined.
 * @returns JSON-safe boot fields.
 */
export function buildThemeBootPayload(section: ThemeSettings | undefined): ThemeBootPayload {
  const settings = resolveThemeSettings(section)
  const windowCrystal = (settings as ThemeSettings & { windowCrystal?: boolean }).windowCrystal === true
  const nativeMaterialRequested = settings.windowAcrylic || windowCrystal
  const transparent = settings.transparentTheme && isWallpaperDataUrl(settings.wallpaperImage)
    && !nativeMaterialRequested
  const backdropBase = resolveBackdropMode({
    minimalMode: settings.minimalMode,
    crystal: false,
    acrylic: false,
    wallpaperImage: settings.wallpaperImage,
    backgroundEffect: settings.backgroundEffect,
  }) as Exclude<BackdropMode, 'acrylic' | 'crystal'>
  return {
    minimalMode: settings.minimalMode,
    preference: settings.preference,
    fontSize: settings.fontSize,
    fontSizes: sectionFontSizes(settings),
    fontFamilies: { text: settings.fontFamilySans, code: settings.fontFamilyCode, terminal: settings.fontFamilyTerminal },
    lightTokens: tokensFor(settings, 'light'),
    darkTokens: tokensFor(settings, 'dark'),
    lightSkin: skinFor(settings, 'light'),
    darkSkin: skinFor(settings, 'dark'),
    lightThemeId: familyFor(settings, 'light').id,
    darkThemeId: familyFor(settings, 'dark').id,
    lightBackground: backgroundFor(settings, 'light'),
    darkBackground: backgroundFor(settings, 'dark'),
    fontSizeInterface: settings.fontSizeInterface,
    glassOpacity: settings.minimalMode ? 100 : transparent ? TRANSPARENT_GLASS_SOLIDITY : settings.glassOpacity,
    windowAcrylic: settings.windowAcrylic,
    ...(windowCrystal ? { windowCrystal } : {}),
    backdropBase,
  }
}

function resolveBootPayload(
  preferenceOrPayload: ThemeBootPayload | ThemePreference = DEFAULT_PREFERENCE,
  fontSize: number | FontSizes = DEFAULT_FONT_SIZE,
  fontFamilies?: FontFamilies,
): ThemeBootPayload {
  if (typeof preferenceOrPayload === 'string') {
    const payload = buildThemeBootPayload({ ...DEFAULT_THEME_SETTINGS, preference: preferenceOrPayload })
    return {
      ...payload,
      fontSize: typeof fontSize === 'number' ? fontSize : fontSize.text,
      fontSizes: typeof fontSize === 'number' ? { ...payload.fontSizes, text: fontSize } : fontSize,
      fontFamilies: fontFamilies ?? payload.fontFamilies,
    }
  }
  return preferenceOrPayload
}

const LIGHT_BACKGROUND = DEEPSEEK_FAMILY.light.background
const DARK_BACKGROUND = DEEPSEEK_FAMILY.dark.background

/** CSS that colors the document canvas before any script executes. */
function bootThemeStyle(payload: ThemeBootPayload): string {
  const preference = payload.preference
  const lightBackground = payload.lightBackground ?? LIGHT_BACKGROUND
  const darkBackground = payload.darkBackground ?? DARK_BACKGROUND
  const light = `:root{color-scheme:light}body{background-color:${lightBackground};--dsh-boot-bg:${lightBackground}}`
  const dark = `:root{color-scheme:dark}body{background-color:${darkBackground};--dsh-boot-bg:${darkBackground}}`
  if (preference === 'light') return light
  if (preference === 'dark') return dark
  return `${light}@media(prefers-color-scheme:dark){${dark}}`
}

/** Build the inline script body for one schema-validated boot payload. */
function bootThemeScript(payload: ThemeBootPayload): string {
  const sizes = FONT_ROLES.map(role =>
    `\n  document.body.style.setProperty(${JSON.stringify(FONT_SIZE_SPECS[role].variable)}, ${JSON.stringify(`${payload.fontSizes[role]}px`)})`).join('')
  const families = FONT_ROLES.flatMap((kind) => {
    const list = normalizeFontFamily(payload.fontFamilies[kind])
    return list === '' ? [] : [`\n  document.body.style.setProperty(${JSON.stringify(fontFamilyVariable(kind))}, ${JSON.stringify(list)})`]
  }).join('')

  return `(() => {
  const preference = ${JSON.stringify(payload.preference)}
  const lightTokens = ${JSON.stringify(payload.lightTokens)}
  const darkTokens = ${JSON.stringify(payload.darkTokens)}
  const lightSkin = ${JSON.stringify(payload.lightSkin ?? DEFAULT_THEME_SKIN)}
  const darkSkin = ${JSON.stringify(payload.darkSkin ?? DEFAULT_THEME_SKIN)}
  const lightThemeId = ${JSON.stringify(payload.lightThemeId ?? DEFAULT_FAMILY_ID)}
  const darkThemeId = ${JSON.stringify(payload.darkThemeId ?? DEFAULT_FAMILY_ID)}
  const fontSizeInterface = ${JSON.stringify(payload.fontSizeInterface)}
  const glassOpacity = ${JSON.stringify(payload.glassOpacity)}
  const systemDark = preference === 'system'
    && typeof matchMedia !== 'undefined'
    && matchMedia('(prefers-color-scheme: dark)').matches
  const dark = preference === 'dark' || systemDark
  const skin = dark ? darkSkin : lightSkin
  const themeId = dark ? darkThemeId : lightThemeId
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  document.documentElement.style.fontSize = fontSizeInterface + 'px'
  const minimal = ${JSON.stringify(payload.minimalMode === true)}
  const flatChrome = minimal || skin === 'codex'
  const backdropBase = ${JSON.stringify(payload.backdropBase ?? 'solid')}
  document.documentElement.toggleAttribute('data-dsh-minimal', ${JSON.stringify(payload.minimalMode === true)})
  const acrylicSupported = document.documentElement.hasAttribute('data-window-material-supported')
  const transparencyDisabled = document.documentElement.hasAttribute('data-window-transparency-disabled')
  const crystalSupported = document.documentElement.hasAttribute('data-window-crystal-supported')
    || acrylicSupported
    || document.documentElement.dataset.platform === 'win32'
  const crystal = !flatChrome && ${JSON.stringify(payload.windowCrystal === true)} && crystalSupported
  const acrylic = !flatChrome && !crystal && ${JSON.stringify(payload.windowAcrylic === true)} && acrylicSupported && !transparencyDisabled
  if (crystal)
    document.documentElement.setAttribute('data-dsh-window-material', 'crystal')
  else if (acrylic)
    document.documentElement.setAttribute('data-dsh-window-material', 'acrylic')
  else document.documentElement.removeAttribute('data-dsh-window-material')
  const backdrop = minimal ? 'solid' : crystal ? 'crystal' : acrylic ? 'acrylic' : backdropBase
  document.documentElement.setAttribute(${JSON.stringify(BACKDROP_ATTR)}, backdrop)
  document.documentElement.dataset.dsThemeSource = preference
  if (skin === 'default') document.documentElement.removeAttribute('data-dsh-skin')
  else document.documentElement.setAttribute('data-dsh-skin', skin)
  document.documentElement.setAttribute(${JSON.stringify(THEME_FAMILY_ATTR)}, themeId)
  document.body.toggleAttribute('data-ds-dark-theme', dark)
  const tokens = dark ? darkTokens : lightTokens
  const writtenTokens = []
  for (const [name, value] of Object.entries(tokens)) {
    if (backdrop === 'crystal' && name === ${JSON.stringify(SIDEBAR_RAIL_FILL_TOKEN)} && value === ${JSON.stringify(SIDEBAR_UNMASKED_FILL)}) continue
    document.body.style.setProperty(name, value)
    writtenTokens.push(name)
  }
  const effectiveGlass = flatChrome ? 100 : glassOpacity
  document.body.style.setProperty('--dsw-alias-glass-opacity', effectiveGlass + '%')
  writtenTokens.push('--dsw-alias-glass-opacity')
  document.body.style.setProperty('--dsh-material-solidity', effectiveGlass + '%')
  writtenTokens.push('--dsh-material-solidity')
  document.body.dataset.dshBootTokens = writtenTokens.join(',')
${sizes}${families}
})()`
}

/**
 * Insert the theme bootstrap immediately after the opening body tag, before
 * the shell mount and module script. Body-less fragments receive it at the
 * end, where the HTML parser has already synthesized a body.
 * @param html - Raw application index HTML.
 * @param payload - Current Host-backed boot fields, or a bare preference for
 *   the historical single-field call.
 * @returns HTML containing the theme bootstrap.
 */
export function injectBootTheme(
  html: string,
  payload: ThemeBootPayload | ThemePreference = DEFAULT_PREFERENCE,
): string {
  const script = `<script>${bootThemeScript(resolveBootPayload(payload))}</script>`
  const body = /<body(?:\s[^>]*)?>/i.exec(html)
  if (body === null) return `${html}${script}`
  const at = body.index + body[0].length
  return `${html.slice(0, at)}${script}${html.slice(at)}`
}

/**
 * The theme bootstrap as an injection row: an inline script immediately after
 * the opening body tag, before the shell mount and module script.
 * @param preferenceOrPayload - Current Host-backed built-in preference, or a
 *   full boot payload that already includes tokens and glass.
 * @param fontSize - Current Host-backed content font size in px. Ignored when
 *   the first argument is a payload.
 * @returns the body script row.
 */
export function bootThemeInjection(
  preferenceOrPayload: ThemePreference | ThemeBootPayload = DEFAULT_PREFERENCE,
  fontSize: number = DEFAULT_FONT_SIZE,
): IndexInjection {
  return {
    kind: 'script',
    placement: 'body',
    text: bootThemeScript(resolveBootPayload(preferenceOrPayload, fontSize)),
  }
}

/**
 * Theme bootstrap rows: head CSS colors the document canvas before
 * first paint, then the body script installs the palette selector and font
 * size and font families before the shell mount and module script.
 * @param preference - Current Host-backed built-in preference.
 * @param fontSizes - Current Host-backed font sizes in px by role.
 * @param fontFamilies - Current Host-backed font lists; each is normalized before embedding.
 * @returns head and body script rows in execution order.
 */
export function bootThemeInjections(
  preferenceOrPayload: ThemePreference | ThemeBootPayload = DEFAULT_PREFERENCE,
  fontSize: number | FontSizes = DEFAULT_FONT_SIZE,
  fontFamilies?: FontFamilies,
): IndexInjection[] {
  const payload = resolveBootPayload(preferenceOrPayload, fontSize, fontFamilies)
  return [
    { kind: 'style', text: bootThemeStyle(payload) },
    { kind: 'script', placement: 'body', text: bootThemeScript(payload) },
  ]
}
