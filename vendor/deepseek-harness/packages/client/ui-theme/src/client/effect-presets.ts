/**
 * Named ambient-gradient color schemes offered by the Appearance backdrop
 * dialog. A preset is only a color bundle — speed, bloom count, and the
 * bloom variant stay user-adjustable whatever scheme is selected. Color
 * slots left empty fall back to the theme's `--dsw-specific-gradient-*`
 * tokens, so presets keep adapting to light/dark through the base wash.
 */

import { DEFAULT_FAMILY_ID } from '../theme-family.ts'
import { AURORA_BACKGROUND_EFFECT_COLORS, type ThemeSettings } from '../theme-settings.ts'

/** Tunables the dialog draft carries (and the runtime consumes). */
export interface EffectScheme {
  /** Color overrides per slot; `''` keeps the theme token. */
  colors: readonly string[]
  /** Flow speed percent. */
  speed: number
  /** Visible bloom count. */
  count: number
  /** Bloom shape variant. */
  variant: ThemeSettings['backgroundEffectVariant']
}

interface EffectPalette {
  readonly colors: readonly string[]
  readonly veil?: string
}

/** One selectable preset: a stable id plus the color bundle it writes. */
export interface EffectPreset extends EffectPalette {
  /** Persisted `backgroundEffectPreset` value. */
  id: ThemeSettings['backgroundEffectPreset']
  /** Light presentation only. The persisted bundle stays portable across modes. */
  light?: EffectPalette
}

/** The theme-token palette (all slots empty). */
export const DEFAULT_EFFECT_PRESET: EffectPreset = {
  id: 'default',
  colors: [],
}

function lightPalette(colors: readonly string[], horizon: string, glow: string): EffectPalette {
  return {
    colors,
    veil: 'radial-gradient(ellipse 60% 83% at 89% 19%, ' + horizon + ', transparent 97%), '
      + 'radial-gradient(ellipse 51% 79% at 6% 88%, ' + glow + ', transparent 94%)',
  }
}

/**
 * Built-in high-aesthetic fluid palettes. `default` follows the active theme's
 * calibrated `--dsw-specific-gradient-*` tokens; `aurora` shares its single
 * source of truth with `AURORA_BACKGROUND_EFFECT_COLORS` in `theme-settings.ts`.
 */
export const EFFECT_PRESETS: readonly EffectPreset[] = [
  DEFAULT_EFFECT_PRESET,
  {
    id: 'aurora',
    colors: AURORA_BACKGROUND_EFFECT_COLORS,
    light: lightPalette(
      ['#f5f9fe', '#dce4ff', '#6bdab4', '#55cfe2', '#b08aed', '#74d892', '#63aff6'],
      '#dfceff9e', '#b2f6d679',
    ),
  },
  {
    id: 'sunset',
    colors: ['', '', '#f97316', '#f43f5e', '#c084fc', '#fbbf24', '#fb7185'],
    light: lightPalette(
      ['#fff3de', '#ffe6ec', '#ffb25d', '#f98191', '#c699e9', '#ffcf77', '#fa93a1'],
      '#decafb80', '#ffe2a591',
    ),
  },
  {
    id: 'ocean',
    colors: ['', '', '#0ea5e9', '#14b8a6', '#3b82f6', '#06b6d4', '#6366f1'],
    light: lightPalette(
      ['#eafcff', '#d7e3ff', '#63bae4', '#51ceb4', '#779ff6', '#63d2e4', '#868ae4'],
      '#bbceff90', '#acf1e782',
    ),
  },
  {
    id: 'sakura',
    colors: ['', '', '#f472b6', '#c084fc', '#fb7185', '#f9a8d4', '#93c5fd'],
    light: lightPalette(
      ['#fff4f3', '#f3e7ff', '#f795ba', '#ca9af1', '#fb889e', '#f9a8d4', '#94b7fc'],
      '#e6d5ff98', '#ffcfdf91',
    ),
  },
]

/**
 * Resolve a stored scheme id to its preset; `custom` and unknown ids have
 * no bundle (the stored colors are used as-is).
 */
export function effectPreset(id: string): EffectPreset | undefined {
  return EFFECT_PRESETS.find(preset => preset.id === id)
}

/** Match the stored colors too so imported or hand-edited settings always take precedence. */
export function effectPalette(id: string, colors: readonly string[], mode: 'light' | 'dark', lightFamily: string): EffectPalette {
  const preset = effectPreset(id)
  if (mode === 'light' && lightFamily === DEFAULT_FAMILY_ID && preset?.light
    && colors.length === preset.colors.length && colors.every((color, i) => color === preset.colors[i])) {
    return preset.light
  }
  return { colors }
}
