/**
 * Named ambient-gradient color schemes offered by the Appearance backdrop
 * dialog. A preset is only a color bundle — speed, bloom count, and the
 * bloom variant stay user-adjustable whatever scheme is selected. Color
 * slots left empty fall back to the theme's `--dsw-specific-gradient-*`
 * tokens, so presets keep adapting to light/dark through the base wash.
 */

import { DEFAULT_BACKGROUND_EFFECT_COLORS, type ThemeSettings } from '../theme-settings.ts'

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

/** One selectable preset: a stable id plus the color bundle it writes. */
export interface EffectPreset {
  /** Persisted `backgroundEffectPreset` value. */
  id: ThemeSettings['backgroundEffectPreset']
  /** Color overrides per slot; `''` keeps the theme token. */
  colors: readonly string[]
}

/** The theme-token palette (all slots empty). */
export const DEFAULT_EFFECT_PRESET: EffectPreset = {
  id: 'default',
  colors: [],
}

/**
 * Built-in high-aesthetic fluid palettes. `default` follows the active theme's
 * calibrated `--dsw-specific-gradient-*` tokens; `aurora` shares its single
 * source of truth with `DEFAULT_BACKGROUND_EFFECT_COLORS` in `theme-settings.ts`.
 */
export const EFFECT_PRESETS: readonly EffectPreset[] = [
  DEFAULT_EFFECT_PRESET,
  {
    id: 'aurora',
    colors: DEFAULT_BACKGROUND_EFFECT_COLORS,
  },
  {
    id: 'sunset',
    colors: ['', '', '#f97316', '#f43f5e', '#c084fc', '#fbbf24', '#fb7185'],
  },
  {
    id: 'ocean',
    colors: ['', '', '#0ea5e9', '#14b8a6', '#3b82f6', '#06b6d4', '#6366f1'],
  },
  {
    id: 'sakura',
    colors: ['', '', '#f472b6', '#c084fc', '#fb7185', '#f9a8d4', '#93c5fd'],
  },
]

/**
 * Resolve a stored scheme id to its preset; `custom` and unknown ids have
 * no bundle (the stored colors are used as-is).
 */
export function effectPreset(id: string): EffectPreset | undefined {
  return EFFECT_PRESETS.find(preset => preset.id === id)
}
